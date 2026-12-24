import { _electron as electron, expect, test, type ElectronApplication, type Page, type TestInfo } from '@playwright/test'
import { mkdtemp, readFile, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'
import { A1_STANDARD_PRESET_ID, A2_HEAVY_12_PRESET_ID, DEFAULT_PRESET_ID, createTrainingPreset, defaultJobSpec, getBuiltInPreset, normalizeTrainingPreset, type JobRuntimeState } from '../../src/shared/training'
import { CONVERGENCE_LEVELS } from '../../src/shared/convergence'
import { COLAB_FEATURES } from '../../src/shared/colab-features'
import { COLAB_RESOURCES_URL } from '../../src/shared/colab-links'

let app: ElectronApplication
let page: Page
let dataPath: string
let errors: string[]

test.beforeEach(async ({}, info) => {
  dataPath = await realpath(await mkdtemp(join(tmpdir(), 'nam-bot-shell-')))
  if (info.title.startsWith('lifetime dashboard')) {
    // Occasional users still see their latest runs, even outside the old 28-day window.
    const finishedAt = '2026-01-01T12:30:00.000Z'
    const startedAt = '2026-01-01T12:00:00.000Z'
    const runs: JobRuntimeState[] = Array.from({ length: info.title.includes('dismisses') ? 8 : 3 }, (_, index) => ({
      jobId: `history-${index}`, jobName: `Capture ${index}`, status: index === 2 ? 'failed' : 'succeeded', pid: null,
      frozenJob: { ...defaultJobSpec, id: `history-${index}`, name: `Capture ${index}`, createdAt: startedAt, updatedAt: startedAt },
      frozenPreset: createTrainingPreset({ id: 'test-preset', name: 'Studio capture' }),
      startedAt: new Date(Date.parse(startedAt) + index * 86_400_000).toISOString(),
      finishedAt: new Date(Date.parse(finishedAt) + index * 86_400_000).toISOString(),
      currentEpoch: 20, plannedEpochs: 100, userMessages: []
    }))
    await writeFile(join(dataPath, 'queue.json'), JSON.stringify(runs))
  }
  if (info.title.startsWith('Jobs search preserves') || info.title.startsWith('Colab queue consent')) {
    const now = new Date().toISOString()
    const runs: JobRuntimeState[] = ['Clean', 'Lead', 'Archive'].map((name, index) => ({
      jobId: `search-${index}`, jobName: name, status: index === 2 ? 'succeeded' : 'queued', pid: null,
      frozenJob: { ...defaultJobSpec, id: `search-${index}`, name, createdAt: now, updatedAt: now, inputAudioPath: 'input.wav', outputAudioPath: `${name}-capture.wav` },
      frozenPreset: createTrainingPreset({ id: `search-preset-${index}`, name: `${name} recipe` }),
      queuedAt: now, ...(index === 2 ? { startedAt: now, finishedAt: now } : {}), userMessages: []
    }))
    await writeFile(join(dataPath, 'queue.json'), JSON.stringify(runs))
  }
  if (info.title.startsWith('branded training reports')) {
    const start = '2026-09-19T10:00:00Z'
    const finish = '2026-09-19T10:18:30Z'
    const modelPath = join(dataPath, 'Studio Amp.nam')
    await writeFile(modelPath, JSON.stringify({ architecture: 'SlimmableContainer', weights: [], config: {} }))
    const runtime: JobRuntimeState = {
      jobId: 'report-run', jobName: 'Studio Amp', status: 'succeeded', pid: null,
      frozenJob: { ...defaultJobSpec, id: 'report-run', name: 'Studio Amp', createdAt: start, updatedAt: start,
        inputAudioPath: 'C:/PRIVATE_CAPTURE_FOLDER/input.wav', uiNotes: 'PRIVATE SESSION NOTES',
        metadata: { name: 'Studio Amp — bright channel', modeledBy: 'Dave Otero', gearMake: 'Marshall', gearModel: 'Plexi', toneType: 'crunch' } },
      frozenPreset: getBuiltInPreset('a2-packed-wavenet-ultra-20'), startedAt: start, finishedAt: finish,
      plannedEpochs: 150, currentEpoch: 150, publishedModelPath: modelPath, resolvedRunDirectory: dataPath,
      latencyAlignment: { mode: 'auto', status: 'auto_applied', delaySamples: 128 },
      deviceSummary: { deviceName: 'NVIDIA GeForce RTX 4090', acceleratorUsed: 'cuda' },
      checkpointSummary: { checkpointCount: 8, packedSubmodels: [3, 8, 12, 16, 20].map((channels, index) => ({
        submodelIndex: index, submodelName: `channels_${channels}`, bestValidationEsr: 0.002 / (index + 1), epoch: 120 + index
      })) },
      esrHistory: Array.from({ length: 150 }, (_, index) => ({ epoch: index + 1, step: (index + 1) * 10,
        models: [3, 8, 12, 16, 20].map((channels, submodelIndex) => ({ submodelIndex, submodelName: `channels_${channels}`,
          esr: (0.1 / (index + 1) + 0.003 * (1 + Math.sin(index * 0.25))) / (submodelIndex + 1) })) })),
      userMessages: ['PRIVATE LOG TEXT']
    }
    await writeFile(join(dataPath, 'queue.json'), JSON.stringify([runtime]))
  }
  const environment: Record<string, string> = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && key !== 'ELECTRON_RUN_AS_NODE') environment[key] = value
  }
  environment.NAM_BOT_DESKTOP_SHELL_SMOKE = '1'
  delete environment.NAM_BOT_COLAB_OAUTH_CLIENT_FILE
  environment.NAM_BOT_DESKTOP_SHELL_DATA = dataPath
  const scale = process.env.NAM_BOT_TEST_SCALE
  app = await electron.launch({
    ...(process.env.NAM_BOT_TEST_EXECUTABLE ? { executablePath: resolve(process.env.NAM_BOT_TEST_EXECUTABLE) } : {}),
    // CI Windows hosts may disable OS animations. Test the explicit smooth path;
    // reduced-motion coverage still exercises the application's instant path.
    args: [...(process.env.NAM_BOT_TEST_EXECUTABLE ? [] : ['.']), '--enable-smooth-scrolling', ...(scale ? [`--force-device-scale-factor=${scale}`] : [])],
    env: environment
  })
  page = await app.firstWindow()
  errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  await expect(page.locator('.app-title-bar')).toBeVisible()
  await expect(page.locator('.app-title-bar-section')).toHaveText('Dashboard')
  await expect(page.locator('.app-title-bar-menu')).toHaveCount(process.platform === 'win32' ? 1 : 0)
})

async function captureNativeWindow(info: TestInfo): Promise<void> {
  try {
    const capture = await app.evaluate(async ({ desktopCapturer, BrowserWindow, systemPreferences }) => {
      if (process.platform === 'darwin' && systemPreferences.getMediaAccessStatus('screen') !== 'granted') {
        return { unavailable: 'Host screen recording permission not granted; native appearance unverified' }
      }
      const window = BrowserWindow.getAllWindows()[0]
      const source = (await desktopCapturer.getSources({ types: ['window'], thumbnailSize: { width: 1800, height: 1200 } }))
        .find((entry) => entry.id === window.getMediaSourceId())
      return source && !source.thumbnail.isEmpty()
        ? { image: source.thumbnail.toPNG().toString('base64') }
        : { unavailable: 'Host did not supply a native window image' }
    })
    if (capture.image) {
      await writeFile(info.outputPath('native-window.png'), Buffer.from(capture.image, 'base64'))
      await info.attach('native-window', { body: Buffer.from(capture.image, 'base64'), contentType: 'image/png' })
      info.annotations.push({ type: 'native-appearance', description: 'Native window captured; visual review required' })
    } else {
      info.annotations.push({ type: 'native-appearance-unavailable', description: capture.unavailable ?? 'Capture unavailable' })
    }
  } catch (error) {
    info.annotations.push({ type: 'native-appearance-unavailable', description: String(error) })
  }
}

async function waitForPropertyScroll(): Promise<void> {
  await page.evaluate(() => new Promise<void>(resolve => {
    const editor = document.querySelector('.property-workspace')
    if (!editor) { resolve(); return }
    let lastTop = editor.scrollTop
    let stableFrames = 0
    const check = (): void => {
      stableFrames = Math.abs(editor.scrollTop - lastTop) < 0.5 ? stableFrames + 1 : 0
      lastTop = editor.scrollTop
      if (stableFrames >= 6) resolve()
      else requestAnimationFrame(check)
    }
    requestAnimationFrame(check)
  }))
}

async function captureRenderer(info: TestInfo, filename: string): Promise<void> {
  await waitForPropertyScroll()
  // Electron's compositor may still hold the prior frame immediately after a
  // scroll or edit. Wait for paint, and use capturePage to honor application zoom.
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
  const image = await app.evaluate(async ({ BrowserWindow }) => (await BrowserWindow.getAllWindows()[0].webContents.capturePage()).toPNG().toString('base64'))
  await writeFile(info.outputPath(filename), Buffer.from(image, 'base64'))
}

test.afterEach(async ({}, info) => {
  if (page && !page.isClosed()) {
    await info.attach('renderer', { body: await page.screenshot({ path: info.outputPath('renderer.png') }), contentType: 'image/png' })
    await captureNativeWindow(info)
  }
  if (app) {
    await app.evaluate(() => { delete process.env.NAM_BOT_DESKTOP_SHELL_ACTIVE })
    await app.close()
  }
  try {
    await info.attach('application-log', { body: await readFile(join(dataPath, 'logs/nam-bot.log')), contentType: 'text/plain' })
  } catch { /* Launch failures may occur before logging initializes. */ }
  await writeFile(info.outputPath('verification.json'), JSON.stringify({
    platform: process.platform, packaged: Boolean(process.env.NAM_BOT_TEST_EXECUTABLE),
    dataPath, errors, annotations: info.annotations
  }, null, 2))
})

async function assertSafeArea(): Promise<void> {
  const expectedZoom = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.getZoomFactor())
  await expect.poll(async () => page.evaluate((zoom) => {
    const bar = document.querySelector('.app-title-bar')!
    const safe = document.querySelector('.app-title-bar-safe-area')!.getBoundingClientRect()
    const wordmark = document.querySelector('.app-title-bar-wordmark')!.getBoundingClientRect()
    const section = document.querySelector('.app-title-bar-section')!.getBoundingClientRect()
    const rect = bar.getBoundingClientRect()
    const main = document.querySelector('main')!.getBoundingClientRect()
    const scale = Number(getComputedStyle(bar).getPropertyValue('--shell-scale'))
    const fullscreen = bar.getAttribute('data-fullscreen') === 'true'
    const platform = bar.getAttribute('data-platform')
    const divider = platform === 'win32' && !fullscreen ? Number.parseFloat(getComputedStyle(bar).borderBottomWidth) : 0
    return {
      // A complete previous-zoom frame can satisfy every geometry check below.
      // Wait for the renderer to match the native zoom used for screen coordinates.
      zoom: Math.abs(scale * zoom - 1) < 0.001,
      fits: section.right <= safe.right + 1 && wordmark.left >= safe.left && section.left > wordmark.right,
      // Windows includes the native top resize border; rounding also varies by DPI.
      height: Math.abs((rect.height - divider) / scale - 44) <= 1.25,
      below: main.top >= rect.bottom,
      macSafe: platform !== 'darwin' || fullscreen || wordmark.left / scale >= 90,
      windowsSafe: platform !== 'win32' || fullscreen || (window.innerWidth - safe.right) / scale >= 120,
      fullscreenSafe: !fullscreen || Math.abs(safe.width - window.innerWidth) < 2
    }
  }, expectedZoom)).toEqual({ zoom: true, fits: true, height: true, below: true, macSafe: true, windowsSafe: true, fullscreenSafe: true })
}

async function transitionNativeWindow(action: 'minimize' | 'restore' | 'maximize' | 'unmaximize'): Promise<void> {
  await test.step(`Wait for native ${action}`, async () => {
    const window = await app.browserWindow(page)
    await window.evaluate((win, event) => new Promise<void>((resolve, reject) => {
      const complete = (): void => {
        clearTimeout(timeout)
        resolve()
      }
      const timeout = setTimeout(() => {
        win.removeListener(event, complete)
        reject(new Error(`Native ${event} event did not arrive: ${JSON.stringify({
          minimized: win.isMinimized(), maximized: win.isMaximized(),
          visible: win.isVisible(), focused: win.isFocused(), bounds: win.getBounds()
        })}`))
      }, 10_000)
      // Register before the action: native events may arrive synchronously on Windows.
      // AppKit focus/state changes alone do not establish that restoration finished.
      win.once(event, complete)
      win[event]()
    }), action)
  })
}

test('application identity preserves profiles and sets native Windows taskbar details', async () => {
  const state = await app.evaluate(({ app, BrowserWindow }) => {
    const handle = BrowserWindow.getAllWindows()[0].getNativeWindowHandle()
    return {
      name: app.getName(),
      isPackaged: app.isPackaged,
      userData: app.getPath('userData'),
      sessionData: app.getPath('sessionData'),
      executablePath: process.execPath,
      appPath: app.getAppPath(),
      handle: process.platform === 'win32' ? handle.readBigUInt64LE().toString() : ''
    }
  })
  expect(state.name).toBe(state.isPackaged ? 'NAM-BOT' : 'NAM-BOT Dev')
  expect(state.userData).toBe(dataPath)
  expect(state.sessionData).toBe(join(dataPath, 'chromium'))
  if (process.platform !== 'win32') return

  const result = await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-File',
    resolve('tests/desktop/windows-app-details.ps1'), '-WindowHandle', state.handle], { windowsHide: true })
  const details: unknown = JSON.parse(result.stdout)
  const relaunchCommand = state.isPackaged
    ? `"${state.executablePath}"`
    : `"${state.executablePath}" "${state.appPath}"`
  // Windows stores at most 255 characters of relaunch command. From a very deep folder the app
  // sets neither the command nor its display name (Windows only honors them as a pair).
  const storable = relaunchCommand.length <= 255
  expect(details).toMatchObject({
    appId: state.isPackaged ? 'com.nambot.app' : 'com.nambot.app.dev',
    relaunchDisplayName: storable ? state.name : null,
    relaunchCommand: storable ? relaunchCommand : null,
    relaunchIcon: `${state.isPackaged ? join(state.executablePath, '..', 'resources', 'icon.ico') : join(state.appPath, 'build', 'icon.ico')},0`
  })
  expect(errors).toEqual([])
})

test('isolated launch, preload, fixed header, zoom, resize and fullscreen', async () => {
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await page.locator('.app-title-bar-brand').hover()
  await expect(page.locator('.app-title-bar-wordmark')).toHaveCSS('animation-name', 'title-bar-flash, title-bar-shake')
  await expect(page.locator('.app-title-bar-brand')).toHaveCSS('cursor', /url\(.*4 1, pointer/)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await expect(page.locator('.app-title-bar-wordmark')).toHaveCSS('animation-name', 'none')
  await page.mouse.move(500, 300)
  expect(await app.evaluate(({ app }) => app.getPath('userData'))).toBe(dataPath)
  expect(await page.evaluate(() => ({ require: typeof Reflect.get(window, 'require'), process: typeof Reflect.get(window, 'process') })))
    .toEqual({ require: 'undefined', process: 'undefined' })
  await expect(page).toHaveTitle('Dashboard — NAM-BOT')
  await expect(page.locator('.app-title-bar [role="status"]')).toHaveCount(0)
  await expect(page.locator('.status-current-job')).toContainText('Idle')
  await assertSafeArea()
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1000, 700))
  for (const zoom of [0.75, 1, 1.25, 1.5]) {
    await app.evaluate(({ BrowserWindow }, factor) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(factor), zoom)
    await assertSafeArea()
  }
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setFullScreen(true))
  await expect(page.locator('.app-title-bar')).toHaveAttribute('data-fullscreen', 'true')
  await assertSafeArea()
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setFullScreen(false))
  await expect(page.locator('.app-title-bar')).toHaveAttribute('data-fullscreen', 'false')
  await assertSafeArea()
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1))
  expect(errors).toEqual([])
})

test('native window lifecycle and application menu commands', async () => {
  const window = await app.browserWindow(page)
  await expect.poll(() => window.evaluate((win) => win.isVisible() && win.isFocused())).toBe(true)
  // Keep a distinct normal size so maximize/unmaximize both perform a transition.
  await window.evaluate((win) => win.setSize(1000, 700))
  // Electron converts between logical and physical pixels, rounding outward, so away from 100%
  // scaling Windows reports a few logical pixels more than were asked for (1002x703 at 125%).
  // At 100% the size is exact; it is never smaller than requested at any scaling.
  const rounding = await app.evaluate(({ BrowserWindow, screen }) =>
    screen.getDisplayMatching(BrowserWindow.getAllWindows()[0].getBounds()).scaleFactor === 1 ? 0 : 3)
  await expect.poll(() => window.evaluate((win, slack) => {
    const { width, height } = win.getBounds()
    return width >= 1000 && width <= 1000 + slack && height >= 700 && height <= 700 + slack ? 'requested size' : `${width}x${height}`
  }, rounding)).toBe('requested size')
  await expect.poll(() => window.evaluate((win) => win.isMaximized())).toBe(false)
  await transitionNativeWindow('minimize')
  await expect.poll(() => window.evaluate((win) => win.isMinimized())).toBe(true)
  await transitionNativeWindow('restore')
  await window.evaluate((win) => { win.show(); win.focus() })
  await expect.poll(() => window.evaluate((win) => ({
    minimized: win.isMinimized(), visible: win.isVisible(), focused: win.isFocused()
  }))).toEqual({ minimized: false, visible: true, focused: true })
  await expect(page.locator('.app-title-bar')).toHaveAttribute('data-focused', 'true')
  await transitionNativeWindow('maximize')
  await expect.poll(() => window.evaluate((win) => win.isMaximized())).toBe(true)
  await assertSafeArea()
  await transitionNativeWindow('unmaximize')
  await expect.poll(() => window.evaluate((win) => win.isMaximized())).toBe(false)
  if (process.platform === 'win32') {
    expect(await window.evaluate((win) => win.isMenuBarVisible())).toBe(false)
    const button = page.getByRole('button', { name: 'Application menu' })
    // Close via Electron because Playwright keys do not drive OS popup menus.
    for (const [name, open] of Object.entries({ Mouse: () => button.click(), F10: () => page.keyboard.press('F10'), NativeF10: () => window.evaluate((win) => {
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'F10' })
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'F10' })
    }), Enter: () => button.press('Enter'), Space: () => button.press('Space') })) {
      await test.step(`Menu via ${name}`, async () => {
        await window.evaluate((win) => win.focus())
        await open()
        await expect(button).toHaveAttribute('aria-expanded', 'true')
        await app.evaluate(({ Menu }) => Menu.getApplicationMenu()!.closePopup())
        await expect(button).toHaveAttribute('aria-expanded', 'false')
        await expect(button).toBeFocused()
      })
    }
    await page.keyboard.press('Alt')
    expect(await window.evaluate((win) => win.isMenuBarVisible())).toBe(false)
  }
  await app.evaluate(({ Menu, BrowserWindow }) => {
    const item = Menu.getApplicationMenu()!.items.find((entry) => entry.label === 'Navigate')!.submenu!.items.find((entry) => entry.label === 'Jobs')!
    item.click(undefined, BrowserWindow.getAllWindows()[0], undefined)
  })
  await expect(page.locator('.app-title-bar-section')).toHaveText('Jobs')
  await expect(page).toHaveTitle('Jobs — NAM-BOT')
  if (process.platform === 'darwin') {
    // Chromium input injection does not dispatch AppKit menu key equivalents.
    // Verify registration and the custom command separately on Mac.
    expect(await app.evaluate(({ Menu }) => Menu.getApplicationMenu()!.items.find(item => item.label === 'Navigate')!
      .submenu!.items.find(item => item.label === 'Dashboard')!.accelerator)).toBe('CmdOrCtrl+1')
    await chooseMenu('Navigate', 'Dashboard')
  } else {
    await window.evaluate((win) => {
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode: '1', modifiers: ['control'] })
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode: '1', modifiers: ['control'] })
    })
  }
  await expect(page.locator('.app-title-bar-section')).toHaveText('Dashboard')
  if (process.platform === 'win32') {
    await window.evaluate((win) => win.webContents.setZoomFactor(1.5))
    await assertSafeArea()
    await app.evaluate(({ Menu }) => {
      const menu = Menu.getApplicationMenu()!
      const popup = menu.popup.bind(menu)
      menu.popup = (options): void => {
        Reflect.set(globalThis, 'shellTestPopupPoint', { x: options?.x, y: options?.y })
        popup(options)
      }
    })
    const button = page.getByRole('button', { name: 'Application menu' })
    const expected = await button.evaluate((element) => {
      const rect = element.getBoundingClientRect()
      return { x: Math.round(rect.left * 1.5), y: Math.round(rect.bottom * 1.5) }
    })
    await button.click()
    await expect(button).toHaveAttribute('aria-expanded', 'true')
    expect(await app.evaluate(() => Reflect.get(globalThis, 'shellTestPopupPoint'))).toEqual(expected)
    await app.evaluate(({ Menu }) => Menu.getApplicationMenu()!.closePopup())
    await expect(button).toHaveAttribute('aria-expanded', 'false')
    await window.evaluate((win) => win.webContents.setZoomFactor(1))
  }
  expect(errors).toEqual([])
})

async function chooseMenu(top: string, label: string): Promise<void> {
  await app.evaluate(({ Menu, BrowserWindow }, selection) => {
    const item = Menu.getApplicationMenu()!.items.find((entry) => entry.label === selection.top)!.submenu!.items.find((entry) => entry.label === selection.label || entry.role === selection.label)!
    if (process.platform === 'darwin' && item.role === 'quit') {
      // Mac native roles bypass MenuItem.click; use AppKit's real quit action.
      Menu.sendActionToFirstResponder('terminate:')
    } else {
      item.click(undefined, BrowserWindow.getAllWindows()[0], undefined)
    }
  }, { top, label })
}

async function settingsMenu(): Promise<string> {
  return process.platform === 'darwin' ? app.evaluate(({ app }) => app.name) : 'Navigate'
}

async function aboutMenu(): Promise<string> {
  return process.platform === 'darwin' ? app.evaluate(({ app }) => app.name) : 'Help'
}

test('dashboard command and status bar preserve unsaved editor navigation', async () => {
  await expect(page.locator('.workspace-toolbar').getByRole('button', { name: 'New job' })).toHaveText('New job')
  await expect(page.locator('.workspace-toolbar').getByRole('button', { name: 'New job' })).toHaveAttribute('title', process.platform === 'darwin' ? 'New job (⌘N)' : 'New job (Ctrl+N)')
  await page.locator('.workspace-toolbar').getByRole('button', { name: 'New job' }).click()
  await page.locator('#job-name').fill('Unsaved status-bar navigation')
  await page.locator('.status-backend').click()
  await expect(page.getByRole('alertdialog')).toBeVisible()
  await page.getByRole('button', { name: 'Keep Editing', exact: true }).click()
  await expect(page.locator('#job-name')).toHaveValue('Unsaved status-bar navigation')
  await page.getByRole('link', { name: 'Dashboard', exact: true }).click()
  await page.getByRole('button', { name: 'Discard and Leave', exact: true }).click()
  await expect(page.getByLabel('Diagnostics summary')).toBeVisible()
  await page.locator('.status-queue').click()
  await expect(page.locator('.app-title-bar-section')).toHaveText('Jobs')
  expect(errors).toEqual([])
})

test('Jobs toolbar saves drafts and creates batches without losing editor actions', async ({}, info) => {
  await chooseMenu('Navigate', 'Jobs')
  const toolbar = page.locator('.workspace-toolbar')
  const search = page.getByRole('searchbox', { name: 'Search jobs' })
  await expect(search).toBeVisible()
  await expect(page.locator('.jobs-empty')).toBeVisible()
  await search.fill('no existing jobs')
  await toolbar.getByRole('button', { name: 'New Job', exact: true }).click()
  await page.locator('#job-name').fill('Workspace draft')
  const output = join(dataPath, 'capture.wav')
  const secondOutput = join(dataPath, 'capture-2.wav')
  await writeFile(output, Buffer.alloc(44))
  await writeFile(secondOutput, Buffer.alloc(44))
  await page.locator('#output-audio-path').fill(output)
  await expect(toolbar.getByRole('button', { name: 'Save Job', exact: true })).toBeEnabled()
  await page.locator('.job-editor-workspace').evaluate(element => { element.scrollTop = element.scrollHeight })
  await expect(toolbar).toBeInViewport()
  await toolbar.getByRole('button', { name: 'Save Job', exact: true }).click()
  await expect(search).toHaveValue('')
  await expect(page.locator('.draft-card h4')).toHaveText('Workspace draft')
  await search.fill('  WORKSPACE  ')
  await expect(page.locator('.draft-card')).toHaveCount(1)
  await expect(page.getByRole('button', { name: 'Queue All', exact: true })).toBeDisabled()
  await expect(page.locator('.draft-card').getByRole('button', { name: 'Edit', exact: true })).toBeEnabled()
  await search.fill('no match')
  await expect(page.getByText('No matching jobs.', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Clear search', exact: true }).click()
  await page.locator('.draft-card').getByRole('button', { name: 'Copy', exact: true }).click()
  await expect(page.locator('.draft-card')).toHaveCount(2)

  const picker = page.waitForEvent('filechooser')
  await toolbar.getByRole('button', { name: 'Add audio files', exact: true }).click()
  await (await picker).setFiles([output, secondOutput])
  await expect(page.getByLabel('Batch Label', { exact: false })).toBeVisible()
  await toolbar.getByRole('button', { name: 'Create Batch', exact: true }).click()
  await expect(page.locator('.draft-card')).toHaveCount(4)
  await page.screenshot({ path: info.outputPath('jobs-drafts.png') })
  expect(errors).toEqual([])
})

test('saved default presets apply to dropped audio and new batches while templates keep their recipe', async ({}, info) => {
  const builtIn = getBuiltInPreset(A2_HEAVY_12_PRESET_ID)
  const preferred = createTrainingPreset({ ...builtIn, id: 'drop-default', name: 'Drop default', builtIn: false, readOnly: false,
    stopping: { mode: 'fixed', level: 'balanced', maxEpochs: null }, values: { ...builtIn.values, epochs: 37 } })
  await page.evaluate(async (preset) => { await window.namBot.presets.save(preset) }, preferred)
  await chooseMenu(await settingsMenu(), 'Settings')
  await page.getByRole('navigation', { name: 'Settings sections' }).getByRole('button', { name: 'Application', exact: true }).click()
  const toolbar = page.locator('.workspace-toolbar')
  const defaultPreset = page.getByLabel('Default preset', { exact: true })
  await expect(defaultPreset).toHaveValue(DEFAULT_PRESET_ID)
  await defaultPreset.selectOption(preferred.id)
  await expect(toolbar.getByRole('status')).toHaveText('Saved')
  expect(JSON.parse(await readFile(join(dataPath, 'settings.json'), 'utf8')).defaultPresetId).toBe(preferred.id)
  await page.reload()
  await expect(defaultPreset).toHaveValue(preferred.id)
  await page.getByRole('navigation', { name: 'Settings sections' }).getByRole('button', { name: 'Application', exact: true }).click()
  await captureRenderer(info, 'default-preset-settings.png')
  await mockColabAccount()
  await page.getByRole('navigation', { name: 'Settings sections' }).getByRole('button', { name: 'Google Colab', exact: true }).click()
  await waitForPropertyScroll()
  await page.getByRole('button', { name: 'Sign in with Google', exact: true }).click()
  const defaultTarget = page.getByRole('group', { name: 'Training location', exact: true })
  await defaultTarget.getByRole('button', { name: 'Google Colab' }).click()
  await expect(defaultTarget.locator('[aria-pressed="true"]')).toHaveText('Google Colab')
  const colabTarget = page.getByRole('group', { name: 'Train on' }).getByRole('button', { name: 'Google Colab' })

  const output = join(dataPath, 'Default capture.wav')
  const secondOutput = join(dataPath, 'Second capture.wav')
  await writeFile(output, Buffer.alloc(44))
  await writeFile(secondOutput, Buffer.alloc(44))
  // Native-backed File objects exercise the same drop handler and path lookup as external files.
  const dropAudio = async (paths: string[]): Promise<void> => {
    await page.evaluate(() => {
      const input = document.createElement('input')
      input.id = 'smoke-drop-input'
      input.type = 'file'
      input.multiple = true
      input.hidden = true
      document.body.append(input)
    })
    const input = page.locator('#smoke-drop-input')
    await input.setInputFiles(paths)
    await input.evaluate((element) => {
      if (!(element instanceof HTMLInputElement) || !element.files) throw new Error('Missing drop files')
      const target = document.querySelector('.jobs-drop-target')
      if (!target) throw new Error('Missing Jobs drop target')
      const transfer = new DataTransfer()
      for (const file of Array.from(element.files)) transfer.items.add(file)
      target.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }))
      element.remove()
    })
  }
  await chooseMenu('Navigate', 'Jobs')
  await dropAudio([output])
  await expect(toolbar.getByRole('heading', { name: 'Edit Job', exact: true })).toBeVisible()
  await expect(colabTarget).toHaveCount(0)
  await expect(page.locator('#preset-select')).toHaveValue(preferred.id)
  await expect(page.locator('#epochs')).toHaveValue('37')
  await expect(toolbar.getByRole('button', { name: 'Save Job', exact: true })).toBeVisible()
  expect(await page.evaluate(() => window.namBot.jobs.listQueue())).toEqual([])
  await toolbar.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(page.locator('.draft-card h4')).toHaveText('Default capture')
  expect(await page.evaluate(() => window.namBot.jobs.listDrafts())).toEqual([
    expect.objectContaining({ presetId: preferred.id, outputAudioPath: output, trainingOverrides: expect.objectContaining({ epochs: 37 }) })
  ])

  await toolbar.getByRole('button', { name: 'New Job', exact: true }).click()
  await expect(page.locator('#preset-select')).toHaveValue(preferred.id)
  await expect(page.locator('#epochs')).toHaveValue('37')
  await expect(page.getByRole('group', { name: 'Packed models', exact: true }).getByRole('checkbox')).toHaveCount(3)
  const sections = page.getByRole('navigation', { name: 'Job editor sections' })
  await sections.getByRole('button', { name: 'Training', exact: true }).click()
  await captureRenderer(info, 'packed-model-options.png')
  await app.evaluate(({ BrowserWindow }) => { const window = BrowserWindow.getAllWindows()[0]; window.setSize(1000, 700); window.webContents.setZoomFactor(1.5) })
  await sections.getByRole('button', { name: 'Training', exact: true }).click()
  await waitForPropertyScroll()
  await page.getByRole('group', { name: 'Packed models', exact: true }).scrollIntoViewIfNeeded()
  await expect.poll(() => page.locator('.job-editor-workspace').evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true)
  await captureRenderer(info, 'packed-model-options-small.png')
  await app.evaluate(({ BrowserWindow }) => { const window = BrowserWindow.getAllWindows()[0]; window.webContents.setZoomFactor(1); window.setSize(1400, 900) })
  await toolbar.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(page.locator('.jobs-drop-target')).toBeVisible()
  await dropAudio([output, secondOutput])
  await expect(page.getByLabel('Batch Label', { exact: false })).toBeVisible()
  await expect(colabTarget).toHaveCount(0)
  await page.locator('.status-default').click()
  await page.locator('#status-training-location').getByText('Both', { exact: true }).click()
  await expect(page.locator('.status-default')).toContainText('Training location: Both')
  await captureRenderer(info, 'batch-both.png')
  await expect(page.locator('#preset-select')).toHaveValue(preferred.id)
  await expect(page.locator('#epochs')).toHaveValue('37')
  await toolbar.getByRole('button', { name: 'Create Batch', exact: true }).click()
  await expect(page.locator('.draft-card')).toHaveCount(3)
  const created = await page.evaluate(() => window.namBot.jobs.listDrafts())
  expect(created).toHaveLength(3)
  for (const draft of created) expect(draft).not.toHaveProperty('trainingTarget')
  await page.getByRole('button', { name: 'Queue All', exact: true }).click()
  const confirmBoth = page.getByRole('alertdialog')
  await expect(confirmBoth).toContainText('Allow Colab for 3 jobs?')
  await expect(confirmBoth).toContainText('paid compute units')
  await expect(confirmBoth).toContainText('2.73')
  await captureRenderer(info, 'both-queue-all.png')
  await confirmBoth.getByRole('button', { name: 'Cancel' }).click()
  expect(await page.evaluate(() => window.namBot.jobs.listQueue())).toEqual([])
  for (const draft of created) expect(draft).toMatchObject({ presetId: preferred.id, trainingOverrides: { epochs: 37 } })

  await chooseMenu(await settingsMenu(), 'Settings')
  await defaultTarget.getByRole('button', { name: 'This computer' }).click()
  await expect(defaultTarget.locator('[aria-pressed="true"]')).toHaveText('This computer')
  await defaultPreset.selectOption(A1_STANDARD_PRESET_ID)
  await expect(toolbar.getByRole('status')).toHaveText('Saved')
  await chooseMenu('Navigate', 'Jobs')
  const template = page.locator('.draft-card').filter({ hasText: 'Default capture' }).last()
  await template.getByRole('button', { name: 'Edit', exact: true }).click()
  await expect(page.locator('#preset-select')).toHaveValue(preferred.id)
  await toolbar.getByRole('button', { name: 'Cancel', exact: true }).click()
  const chooser = page.waitForEvent('filechooser')
  await template.getByRole('button', { name: 'Create Batch', exact: true }).click()
  await (await chooser).setFiles([output, secondOutput])
  await expect(colabTarget).toHaveCount(0)
  await expect(page.locator('#preset-select')).toHaveValue(preferred.id)
  await expect(page.locator('#epochs')).toHaveValue('37')
  await toolbar.getByRole('button', { name: 'Cancel', exact: true }).click()
  await page.getByRole('alertdialog').getByRole('button', { name: 'Discard Changes', exact: true }).click()
  await expect(page.locator('.jobs-drop-target')).toBeVisible()
  await chooseMenu(await settingsMenu(), 'Settings')
  await defaultPreset.selectOption(preferred.id)
  await expect(toolbar.getByRole('status')).toHaveText('Saved')
  await chooseMenu('Navigate', 'Presets')
  const preferredRow = page.locator('.preset-library-row').filter({ has: page.getByRole('heading', { name: preferred.name, exact: true }) })
  await preferredRow.getByRole('button', { name: 'Delete', exact: true }).click()
  const confirmation = page.getByRole('alertdialog')
  await expect(confirmation).toContainText('A2 Standard will become your default.')
  await confirmation.getByRole('button', { name: 'Delete', exact: true }).click()
  await expect(preferredRow).toHaveCount(0)
  await expect.poll(() => page.evaluate(() => window.namBot.settings.get())).toMatchObject({ defaultPresetId: DEFAULT_PRESET_ID })
  await chooseMenu(await settingsMenu(), 'Settings')
  await expect(defaultPreset).toHaveValue(DEFAULT_PRESET_ID)
  await chooseMenu('Navigate', 'Jobs')
  const fallbackOutput = join(dataPath, 'A2 fallback.wav')
  await writeFile(fallbackOutput, Buffer.alloc(44))
  await dropAudio([fallbackOutput])
  await expect(toolbar.getByRole('heading', { name: 'Edit Job', exact: true })).toBeVisible()
  await expect(page.locator('#preset-select')).toHaveValue(DEFAULT_PRESET_ID)
  await toolbar.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(page.locator('.draft-card h4').filter({ hasText: 'A2 fallback' })).toHaveCount(1)
  expect(await page.evaluate(() => window.namBot.jobs.listDrafts())).toEqual(expect.arrayContaining([
    expect.objectContaining({ outputAudioPath: fallbackOutput, presetId: DEFAULT_PRESET_ID, trainingOverrides: expect.objectContaining({ epochs: getBuiltInPreset(DEFAULT_PRESET_ID).values.epochs }) })
  ]))
  expect(errors).toEqual([])
})

test('shared typography and card styling stay consistent across workspaces', async ({}, info) => {
  const now = new Date().toISOString()
  const runtime: JobRuntimeState = {
    jobId: 'style-audit', jobName: 'Studio capture', status: 'running', pid: null,
    frozenJob: { ...defaultJobSpec, id: 'style-audit', name: 'Studio capture', createdAt: now, updatedAt: now },
    frozenPreset: getBuiltInPreset(DEFAULT_PRESET_ID), startedAt: now,
    currentEpoch: 25, plannedEpochs: 100, userMessages: []
  }
  await app.evaluate(({ BrowserWindow, ipcMain }, current) => {
    ipcMain.removeHandler('jobs:listQueue')
    ipcMain.handle('jobs:listQueue', () => [current])
    BrowserWindow.getAllWindows()[0].webContents.send('queue:updated', [current])
  }, runtime)

  for (const width of [1400, 1000]) {
    await app.evaluate(({ BrowserWindow }, value) => {
      const window = BrowserWindow.getAllWindows()[0]
      window.setSize(value, 950)
      window.webContents.setZoomFactor(1)
    }, width)
    const cardStyles: Record<string, Record<string, string>[]> = {}
    for (const view of ['Dashboard', 'Jobs']) {
      await chooseMenu('Navigate', view)
      const card = page.locator('.queue-card')
      await expect(card).toBeVisible()
      await page.mouse.move(100, 150)
      await expect(card).toHaveCSS('background-color', 'rgb(20, 20, 23)')
      await expect(card.locator('h4')).toHaveCSS('font-size', '22px')
      await expect(card.locator('.queue-card-headline')).toHaveCSS('font-size', '14px')
      await card.locator('h4').hover()
      await expect(card).toHaveCSS('background-color', 'rgb(27, 27, 32)')
      await expect(card).toHaveCSS('transform', 'none')
      await expect(card).toHaveCSS('box-shadow', 'none')
      await card.getByRole('button', { name: 'Show Details', exact: true }).click()
      cardStyles[view] = await card.evaluate(element => {
        const selectors = [':scope', 'h4', '.queue-status-badge', '.queue-card-headline', '.queue-card-stat', '.runtime-detail-column', '.btn-orange']
        const properties = ['font-size', 'font-family', 'padding', 'gap', 'border-width', 'box-shadow', 'transform']
        return selectors.map(selector => {
          const target = selector === ':scope' ? element : element.querySelector(selector)!
          const style = getComputedStyle(target)
          return Object.fromEntries(properties.map(property => [property, style.getPropertyValue(property)]))
        })
      })
      await captureRenderer(info, `style-${view.toLowerCase()}-${width}.png`)
    }
    expect(cardStyles.Dashboard).toEqual(cardStyles.Jobs)
  }

  for (const [menu, view] of [['Navigate', 'Dashboard'], ['Navigate', 'Presets'], [await settingsMenu(), 'Settings'], ['Navigate', 'Diagnostics'], ['Help', 'Setup Guide']]) {
    await chooseMenu(menu, view)
    await app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]
      window.setSize(1400, 950)
      window.webContents.setZoomFactor(1)
    })
    await expect(page.locator('.workspace-title h1')).toHaveCSS('font-size', '28px')
    if (view === 'Dashboard' || view === 'Diagnostics') {
      await expect(page.locator('.diagnostic-summary-detail').first()).toHaveCSS('font-size', '14px')
      await expect(page.locator('.diagnostic-summary-heading').first()).toHaveCSS('font-size', '12px')
    }
    await captureRenderer(info, `style-${view.toLowerCase().replaceAll(' ', '-')}.png`)
    await app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows()[0]
      window.setSize(1000, 700)
      window.webContents.setZoomFactor(1.5)
    })
    await expect.poll(() => page.locator('.workspace-content > .layout-main').evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true)
    await captureRenderer(info, `style-${view.toLowerCase().replaceAll(' ', '-')}-zoom.png`)
  }
  expect(errors).toEqual([])
})

test('convergence feedback stays read-only on Jobs and Dashboard at normal and narrow widths', async ({}, info) => {
  const now = new Date().toISOString()
  const runtime: JobRuntimeState = {
    jobId: 'convergence-display', jobName: 'Packed model convergence', status: 'running', pid: 1234,
    frozenJob: { ...defaultJobSpec, id: 'convergence-display', createdAt: now, updatedAt: now },
    frozenPreset: getBuiltInPreset(DEFAULT_PRESET_ID), currentEpoch: 645, plannedEpochs: 666, startedAt: now, userMessages: [],
    terminalProgress: { currentEpoch: 645, totalEpochs: 666, percent: 97 },
    convergence: { version: 1, policy: { mode: 'fixed', level: 'balanced', maxEpochs: null }, originalEpochLimit: 666,
      epoch: 645, validatedEpochs: 645, phase: 'monitoring', achievedLevel: 'balanced', message: null, completionReason: null, changes: [],
      levels: CONVERGENCE_LEVELS.map(level => ({ level, confirmations: level === 'thorough' ? 0 : 5,
        qualified: level !== 'thorough', firstReachedEpoch: level === 'fast' ? 417 : level === 'balanced' ? 645 : null, waitingModels: [] })) }
  }
  const auto: JobRuntimeState = structuredClone(runtime)
  auto.jobId = 'convergence-auto'
  auto.jobName = 'Auto convergence run'
  auto.frozenJob.id = auto.jobId
  auto.frozenJob.stopping = { mode: 'convergence', level: 'thorough', maxEpochs: 2000 }
  auto.plannedEpochs = 2000
  auto.terminalProgress = { currentEpoch: 645, totalEpochs: 2000, percent: 32.25 }
  if (!auto.convergence) throw new Error('Missing convergence fixture')
  auto.convergence.policy = auto.frozenJob.stopping
  auto.convergence.originalEpochLimit = null
  auto.convergence.levels = auto.convergence.levels.map(level => ({ ...level,
    recentImprovement: level.level === 'thorough' ? 0.024 : 0.001, observationCount: 151 }))
  await app.evaluate(({ BrowserWindow, ipcMain }, current) => {
    ipcMain.removeHandler('jobs:listQueue')
    ipcMain.handle('jobs:listQueue', () => current)
    BrowserWindow.getAllWindows()[0].webContents.send('queue:updated', current)
  }, [runtime, auto])
  expect(await page.evaluate(() => 'updateStoppingPolicy' in window.namBot.jobs)).toBe(false)
  for (const view of ['Jobs', 'Dashboard']) {
    await chooseMenu('Navigate', view)
    for (const run of [runtime, auto]) {
      const card = page.locator('.queue-card').filter({ has: page.getByRole('heading', { name: run.jobName, exact: true }) })
      const panel = card.getByRole('region', { name: 'Convergence status', exact: true })
      await expect(panel).toHaveCount(0)
      await card.getByRole('button', { name: 'Show Details', exact: true }).click()
      await expect(panel.locator('.runtime-detail-label')).toHaveText(['Mode', 'Convergence'])
      await expect(panel.locator('.runtime-detail-fact')).toHaveCount(2)
      await expect(panel.locator('[title]')).toHaveAttribute('title', /first reached at epoch 645/)
      await expect(panel.getByRole('button')).toHaveCount(0)
      await expect(panel.getByRole('spinbutton')).toHaveCount(0)
      await expect(card.getByRole('button', { name: 'Stop', exact: true })).toBeVisible()
      if (run === runtime) {
        await expect(panel).toContainText('Fixed epochs')
        await expect(panel).toContainText('Monitoring only')
        await expect(panel).toContainText('Threshold confirmed · 5/5 checks')
      } else {
        await expect(panel).toContainText('Auto convergence · Obsessive')
        await expect(panel).toContainText('2.40% recent improvement · target <0.25%')
        await expect(card.locator('.training-progress-group')).toBeVisible()
        await expect(card.locator('.training-progress-meta')).toHaveText('32% of safety limit')
      }
    }
    const panels = page.getByRole('region', { name: 'Convergence status', exact: true })
    for (const [width, height, zoom] of [[1400, 950, 1], [1000, 700, 1], [1000, 700, 1.5]]) {
      await app.evaluate(({ BrowserWindow }, size) => {
        const window = BrowserWindow.getAllWindows()[0]
        window.setSize(size.width, size.height)
        window.webContents.setZoomFactor(size.zoom)
      }, { width, height, zoom })
      await page.locator('.runtime-overview-column').first().scrollIntoViewIfNeeded()
      await assertSafeArea()
      for (const panel of await panels.all()) {
        await expect.poll(() => panel.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true)
      }
      await expect.poll(() => page.locator('.workspace-content > .layout-main').evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true)
      await captureRenderer(info, `convergence-${view.toLowerCase()}-${width}-${zoom}.png`)
      await page.locator('.queue-card').filter({ has: page.getByRole('heading', { name: auto.jobName, exact: true }) })
        .getByRole('region', { name: 'Convergence status', exact: true }).scrollIntoViewIfNeeded()
      await captureRenderer(info, `training-progress-${view.toLowerCase()}-${width}-${zoom}.png`)
      await page.locator('.queue-card').filter({ has: page.getByRole('heading', { name: auto.jobName, exact: true }) })
        .locator('.queue-card-status-row').scrollIntoViewIfNeeded()
      await captureRenderer(info, `convergence-${view.toLowerCase()}-headline-${width}-${zoom}.png`)
    }
    // Restore zoom for Electron pointer coordinates.
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1))
    for (const run of [runtime, auto]) {
      const card = page.locator('.queue-card').filter({ has: page.getByRole('heading', { name: run.jobName, exact: true }) })
      await card.getByRole('button', { name: 'Hide Details', exact: true }).click()
    }
    await expect(panels).toHaveCount(0)
    await captureRenderer(info, `convergence-${view.toLowerCase()}-collapsed.png`)
  }
  expect(errors).toEqual([])
})

test('convergence job mode is remembered and survives draft saving', async ({}, info) => {
  await chooseMenu('File', 'New Job')
  const output = join(dataPath, 'Convergence capture.wav')
  await writeFile(output, Buffer.alloc(44))
  await page.locator('#output-audio-path').fill(output)
  await page.getByRole('region', { name: 'Name & audio', exact: true }).getByRole('button', { name: 'Use Output Filename' }).click()
  await page.getByRole('navigation', { name: 'Job editor sections' }).getByRole('button', { name: 'Training', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Auto convergence', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByRole('group', { name: 'Training mode', exact: true }).getByRole('button')).toHaveText(['Auto convergence', 'Fixed epochs'])
  await page.getByRole('button', { name: 'Fixed epochs', exact: true }).click()
  await page.locator('#epochs').fill('777')
  await page.getByRole('button', { name: 'Auto convergence', exact: true }).click()
  await expect(page.locator('#epochs')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Fixed epochs', exact: true })).toHaveText('Fixed epochs')
  await page.getByRole('button', { name: 'Obsessive', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Obsessive', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await page.getByRole('button', { name: 'Fast', exact: true }).focus()
  await page.keyboard.press('Space')
  await expect(page.getByRole('button', { name: 'Fast', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await page.getByRole('button', { name: 'Fixed epochs', exact: true }).click()
  await expect(page.locator('#epochs')).toBeEnabled()
  await expect(page.locator('#epochs')).toHaveValue('777')
  await page.getByRole('button', { name: 'Auto convergence', exact: true }).click()
  const settings = page.getByRole('region', { name: 'Training mode settings', exact: true })
  await expect(settings.getByRole('checkbox')).toHaveCount(0)
  await expect(settings.getByRole('group', { name: 'Training mode', exact: true })).toBeVisible()
  await expect(page.locator('#job-training-cap')).toBeVisible()
  await expect(page.locator('#job-training-cap')).toHaveValue('2000')
  await expect(page.locator('#job-training-cap')).toHaveAttribute('required', '')
  await page.locator('#job-training-cap').fill('3000')
  await page.locator('#job-training-cap').fill('')
  await page.locator('#job-training-cap').blur()
  await expect(page.locator('#job-training-cap')).toHaveValue('3000')
  await page.getByRole('button', { name: 'Fixed epochs', exact: true }).click()
  await page.getByRole('button', { name: 'Auto convergence', exact: true }).click()
  await expect(page.locator('#job-training-cap')).toHaveValue('3000')
  await settings.scrollIntoViewIfNeeded()
  await captureRenderer(info, 'convergence-job-editor.png')
  await page.locator('.workspace-toolbar').getByRole('button', { name: 'Save Job', exact: true }).click()
  await page.locator('.draft-card').getByRole('button', { name: 'Edit', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Auto convergence', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByRole('button', { name: 'Fixed epochs', exact: true })).toHaveText('Fixed epochs')
  await expect(page.locator('#job-training-cap')).toHaveValue('3000')
  await chooseMenu('File', 'New Job')
  await expect(page.getByRole('button', { name: 'Auto convergence', exact: true })).toHaveAttribute('aria-pressed', 'true')
  // Built-in A2 rules take precedence; presets with Last used restore the saved choice.
  await expect(page.getByRole('button', { name: 'Balanced', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await expect(page.locator('#job-training-cap')).toHaveValue('2000')
  await page.locator('#preset-select').selectOption(A1_STANDARD_PRESET_ID)
  await expect(page.getByRole('button', { name: 'Fast', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await expect(page.locator('#job-training-cap')).toHaveValue('3000')
  await app.evaluate(({ BrowserWindow }) => { const window = BrowserWindow.getAllWindows()[0]; window.setSize(1000, 700); window.webContents.setZoomFactor(1.5) })
  await page.getByRole('navigation', { name: 'Job editor sections' }).getByRole('button', { name: 'Training', exact: true }).click()
  await settings.scrollIntoViewIfNeeded()
  await captureRenderer(info, 'convergence-job-editor-zoom.png')
  await expect.poll(() => page.locator('.job-editor-workspace').evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true)
  expect(errors).toEqual([])
})

test('early ESR charts keep their scale and terminal logs follow until scrolled up', async ({}, info) => {
  const now = new Date().toISOString()
  const runtime: JobRuntimeState = {
    jobId: 'live-display', jobName: 'Live display', status: 'running', pid: null,
    frozenJob: { ...defaultJobSpec, id: 'live-display', name: 'Live display', createdAt: now, updatedAt: now },
    frozenPreset: getBuiltInPreset(DEFAULT_PRESET_ID), startedAt: now,
    currentEpoch: 2, plannedEpochs: 100, userMessages: [],
    esrHistory: [1, 2].map((epoch) => ({ epoch, step: epoch, models: [{ submodelIndex: null, esr: 0.1 / epoch }] }))
  }
  // Simulate display updates only; shell smoke mode never launches training.
  await app.evaluate(({ BrowserWindow, ipcMain }, current) => {
    ipcMain.removeHandler('jobs:listQueue')
    ipcMain.handle('jobs:listQueue', () => [current])
    BrowserWindow.getAllWindows()[0].webContents.send('queue:updated', [current])
    let content = Array.from({ length: 100 }, (_, index) => `Terminal line ${index + 1}\n`).join('')
    ipcMain.removeHandler('logs:getTerminalChunk')
    ipcMain.handle('logs:getTerminalChunk', (_event, _jobId: string, offset: number | null) => ({
      content: content.slice(offset ?? 0), nextOffset: content.length, reset: offset === null, truncated: false
    }))
    ipcMain.on('smoke:append-output', (_event, line: string) => { content += `${line}\n` })
  }, runtime)
  const appendLine = async (line: string): Promise<void> => {
    await app.evaluate(({ ipcMain }, text) => { ipcMain.emit('smoke:append-output', null, text) }, line)
  }

  for (const view of ['Jobs', 'Dashboard']) {
    await chooseMenu('Navigate', view)
    const card = page.locator('.queue-card').filter({ has: page.getByRole('heading', { name: 'Live display', exact: true }) })
    await card.getByRole('button', { name: 'Show Details', exact: true }).click()
    const chart = card.getByRole('region', { name: 'Validation ESR history' })
    const slider = chart.getByRole('slider')
    await expect(slider).toHaveAttribute('aria-valuemax', '2')
    await expect(slider.locator('text').last()).toHaveText('20')
    const span = await slider.locator('polyline').first().evaluate(element => {
      const points = (element.getAttribute('points') ?? '').split(' ').map(point => Number(point.split(',')[0]))
      return points[1] - points[0]
    })
    expect(span).toBeGreaterThan(0)
    expect(span).toBeLessThan(50)
    await slider.press('Home')
    await expect(slider).toHaveAttribute('aria-valuenow', '1')
    await slider.press('ArrowRight')
    await slider.press('ArrowRight')
    await expect(slider).toHaveAttribute('aria-valuenow', '2')
    await chart.screenshot({ path: info.outputPath(`esr-early-${view.toLowerCase()}.png`) })

    await card.getByRole('button', { name: 'Show Logs', exact: true }).click()
    const log = card.locator('.queue-inline-log-body')
    const following = card.locator('.queue-inline-log-follow-state')
    const distanceFromBottom = async (): Promise<number> => log.evaluate(element => element.scrollHeight - element.clientHeight - element.scrollTop)
    await expect(following).toHaveText('Auto-scroll active')
    await expect.poll(distanceFromBottom).toBeLessThanOrEqual(2)
    await appendLine(`${view}: following update`)
    await expect(log).toContainText(`${view}: following update`)
    await expect.poll(distanceFromBottom).toBeLessThanOrEqual(2)
    await log.evaluate(element => { element.scrollTop = 100 })
    await expect(following).toHaveText('Auto-scroll paused')
    await appendLine(`${view}: paused update`)
    await expect(log).toContainText(`${view}: paused update`)
    await expect.poll(() => log.evaluate(element => element.scrollTop)).toBe(100)
    await card.getByRole('button', { name: 'Hide Logs', exact: true }).click()
    await card.getByRole('button', { name: 'Show Logs', exact: true }).click()
    await expect(following).toHaveText('Auto-scroll paused')
    await expect.poll(() => log.evaluate(element => element.scrollTop)).toBe(100)
    await log.evaluate(element => { element.scrollTop = element.scrollHeight })
    await expect(following).toHaveText('Auto-scroll active')
    await appendLine(`${view}: resumed update`)
    await expect(log).toContainText(`${view}: resumed update`)
    await expect.poll(distanceFromBottom).toBeLessThanOrEqual(2)
    await card.locator('.queue-inline-log').screenshot({ path: info.outputPath(`following-log-${view.toLowerCase()}.png`) })
  }
  expect(errors).toEqual([])
})

test('branded training reports save real PNG and offline HTML from Jobs without success notices', async ({}, info) => {
  test.setTimeout(120_000)
  const destinations = { html: info.outputPath('Studio Amp.training.html'), png: info.outputPath('Studio Amp.training.png') }
  await app.evaluate(({ dialog }, paths) => {
    dialog.showSaveDialog = async (...args: unknown[]) => {
      const options = args.at(-1)
      const png = typeof options === 'object' && options !== null && 'title' in options && options.title === 'Save training image'
      return { canceled: false, filePath: png ? paths.png : paths.html }
    }
  }, destinations)
  await expect(page.getByRole('button', { name: 'Save Report', exact: true })).toHaveCount(0)
  for (const format of ['HTML', 'PNG']) {
    await chooseMenu('Navigate', 'Jobs')
    const card = page.locator('.queue-card').filter({ has: page.getByRole('heading', { name: 'Studio Amp', exact: true }) })
    const finishedTime = card.locator('time[datetime="2026-09-19T10:18:30Z"]')
    await expect(finishedTime).toHaveText(await page.evaluate(() => new Date('2026-09-19T10:18:30Z').toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })))
    await captureRenderer(info, 'report-finished-run.png')
    const before = await card.getByRole('button', { name: 'Save Report', exact: true }).boundingBox()
    await card.getByRole('button', { name: 'Save Report', exact: true }).click()
    await page.getByRole('alertdialog').getByRole('button', { name: `Save ${format}`, exact: true }).click()
    await expect(card.getByRole('button', { name: 'Save Report', exact: true })).toBeEnabled({ timeout: 40_000 })
    const exportErrors = await card.getByRole('alert').allTextContents()
    expect(exportErrors, `${format} report export should complete without errors: ${exportErrors.join('\n')}`).toEqual([])
    const destination = format === 'PNG' ? destinations.png : destinations.html
    expect((await readFile(destination)).length, `${format} report should be written before export completes`).toBeGreaterThan(0)
    await expect(card.getByText(/report saved\./i)).toHaveCount(0)
    expect(await card.getByRole('button', { name: 'Save Report', exact: true }).boundingBox()).toEqual(before)
    await captureRenderer(info, `report-after-save-${format.toLowerCase()}.png`)
  }
  const size = await app.evaluate(({ nativeImage }, path) => nativeImage.createFromPath(path).getSize(), destinations.png)
  expect(size.width).toBe(1000)
  expect(size.height).toBeGreaterThan(500)
  const html = await readFile(destinations.html, 'utf8')
  expect(html).not.toMatch(/PRIVATE_CAPTURE_FOLDER|PRIVATE SESSION NOTES|PRIVATE LOG TEXT/)
  await app.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0]
    window.setSize(1000, 700)
    window.webContents.setZoomFactor(1.5)
  })
  await assertSafeArea()
  await chooseMenu('Navigate', 'Dashboard')
  await page.getByRole('table', { name: 'Recent completed runs' }).scrollIntoViewIfNeeded()
  await captureRenderer(info, 'report-dashboard-small.png')
  await chooseMenu('Navigate', 'Jobs')
  await page.locator('.queue-card time').scrollIntoViewIfNeeded()
  await captureRenderer(info, 'report-finished-run-small.png')
  const reportWindow = app.waitForEvent('window')
  const reportId = await app.evaluate(async ({ BrowserWindow }, path) => {
    const window = new BrowserWindow({ show: false, width: 1200, height: 1000,
      webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true, backgroundThrottling: false, partition: 'report-browser-test' } })
    await window.loadFile(path)
    // Exercise the exported report as a visible document. Hidden windows can
    // stop painting during Playwright screenshots on newer Electron versions.
    window.showInactive()
    return window.id
  }, destinations.html)
  const report = await reportWindow
  const reportErrors: string[] = []
  report.on('pageerror', error => reportErrors.push(error.message))
  try {
    await expect(report.locator('html')).toHaveAttribute('data-report-ready', 'true')
    await expect(report.getByRole('heading', { name: 'Saved model ESR', exact: true })).toBeVisible()
    await expect(report.locator('.report-metrics .runtime-esr-item')).toHaveCount(5)
    await expect(report.getByRole('link')).toHaveCount(1)
    await expect(report.getByRole('link', { name: 'NAM-BOT GitHub' })).toHaveAttribute('href', 'https://github.com/daveotero/nam-bot')
    expect(await report.evaluate(() => typeof window.namBot)).toBe('undefined')
    expect(await report.evaluate(() => document.fonts.check('18px VT323'))).toBe(true)
    await report.emulateMedia({ reducedMotion: 'no-preference' })
    await report.locator('.nam-bot-brand').hover()
    await expect(report.locator('.nam-bot-brand')).toHaveCSS('cursor', /url\(.*data:image\/png.*4 1, pointer/)
    await expect(report.locator('.nam-bot-wordmark')).toHaveCSS('animation-name', 'title-bar-flash, title-bar-shake')
    await report.emulateMedia({ reducedMotion: 'reduce' })
    await expect(report.locator('.nam-bot-wordmark')).toHaveCSS('animation-name', 'none')
    await report.emulateMedia({ reducedMotion: 'no-preference' })
    await expect.poll(() => report.evaluate(() => {
      const overview = document.querySelector('.report-overview')!.getBoundingClientRect()
      const metrics = document.querySelector('.report-metrics')!.getBoundingClientRect()
      return Math.abs(overview.top - metrics.top) < 1 && metrics.left > overview.right
    })).toBe(true)
    const slider = report.getByRole('slider', { name: 'Inspect training epoch' })
    await slider.press('Home')
    await expect(slider).toHaveAttribute('aria-valuenow', '1')
    await slider.press('ArrowRight')
    await expect(slider).toHaveAttribute('aria-valuenow', '2')
    await expect(report.getByText('Values at epoch 2 · Pinned')).toBeVisible()
    await report.getByRole('button', { name: 'Return to latest', exact: true }).click()
    await expect(slider).toHaveAttribute('aria-valuenow', '150')
    await report.getByRole('button', { name: '30 epochs', exact: true }).click()
    await expect(slider).toHaveAttribute('aria-valuemin', '121')
    await report.getByRole('button', { name: '100 epochs', exact: true }).click()
    await expect(slider).toHaveAttribute('aria-valuemin', '51')
    await report.getByRole('button', { name: 'All', exact: true }).click()
    const legend = report.locator('.esr-chart-model').first()
    await legend.click()
    await expect(legend).toHaveAttribute('aria-pressed', 'false')
    await expect(slider.locator('polyline')).toHaveCount(4)
    await legend.click()
    await expect(slider.locator('polyline')).toHaveCount(5)
    await slider.hover({ position: { x: 250, y: 100 } })
    await expect(report.locator('.esr-chart-readout > span').first()).not.toContainText('Latest')
    await slider.click({ position: { x: 350, y: 100 } })
    await expect(report.locator('.esr-chart-readout')).toContainText('Pinned')
    await slider.press('Escape')
    await report.screenshot({ path: info.outputPath('report-full.png'), fullPage: true })
    await app.evaluate(({ BrowserWindow }, id) => {
      const window = BrowserWindow.fromId(id)
      window?.setSize(1000, 700)
      window?.webContents.setZoomFactor(1.5)
    }, reportId)
    expect(await report.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true)
    await expect.poll(() => report.locator('.esr-chart-plot').evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true)
    // Playwright fullPage capture clips Electron pages with non-default zoom.
    // Capture the compositor at the top, chart, and footer instead.
    for (const [section, selector] of [['top', '.report-brand'], ['chart', '.esr-chart'], ['footer', '.report-footer']]) {
      await report.locator(selector).scrollIntoViewIfNeeded()
      await report.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
      const png = await app.evaluate(async ({ BrowserWindow }, id) => {
        const window = BrowserWindow.fromId(id)
        if (!window) throw new Error('Report window is unavailable')
        return (await window.webContents.capturePage()).toPNG().toString('base64')
      }, reportId)
      await writeFile(info.outputPath(`report-zoom-${section}.png`), Buffer.from(png, 'base64'))
    }
    await app.evaluate(({ BrowserWindow }, id) => {
      const window = BrowserWindow.fromId(id)
      window?.setSize(390, 844)
      window?.webContents.setZoomFactor(1)
    }, reportId)
    await expect.poll(() => report.locator('.esr-chart-plot').evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true)
    await expect.poll(() => report.evaluate(() => {
      const overview = document.querySelector('.report-overview')!.getBoundingClientRect()
      const metrics = document.querySelector('.report-metrics')!.getBoundingClientRect()
      return metrics.top >= overview.bottom && Math.abs(metrics.left - overview.left) < 1
    })).toBe(true)
    await report.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
    await report.screenshot({ path: info.outputPath('report-phone.png'), fullPage: true })
    expect(reportErrors).toEqual([])
  } finally {
    await app.evaluate(({ BrowserWindow }, id) => BrowserWindow.fromId(id)?.destroy(), reportId)
  }
  expect(errors).toEqual([])
})

test('job audio drops use disk paths, protect the default signal and edit only this draft', async ({}, info) => {
  await chooseMenu('File', 'New Job')
  const input = page.locator('#input-audio-path')
  const output = page.locator('#output-audio-path')
  const save = page.locator('.workspace-toolbar').getByRole('button', { name: 'Save Job', exact: true })
  const capture = join(dataPath, 'Office Heavy 12 – reamped.WAV')
  const dry = join(dataPath, 'Dry signal.wav')
  const unsupported = join(dataPath, 'readme.txt')
  const wav = Buffer.from('524946462600000057415645666d7420100000000100010080bb0000007701000200100064617461020000000000', 'hex')
  await Promise.all([writeFile(capture, wav), writeFile(dry, wav), writeFile(unsupported, 'notes')])
  // Keep real disk-backed File objects all the way through Electron's isolated preload.
  await page.evaluate(() => {
    const source = document.createElement('input')
    source.id = 'drop-source'
    source.type = 'file'
    source.multiple = true
    source.hidden = true
    document.body.append(source)
  })
  const drag = async (selector: string, paths: string[], type = 'drop'): Promise<void> => {
    await page.locator('#drop-source').setInputFiles(paths)
    await page.locator(selector).evaluate((target, eventType) => {
      const dataTransfer = new DataTransfer()
      for (const file of Array.from(document.querySelector<HTMLInputElement>('#drop-source')?.files ?? [])) {
        dataTransfer.items.add(file)
      }
      const event = new DragEvent(eventType, { dataTransfer, bubbles: true, cancelable: true })
      target.dispatchEvent(event)
      if (!event.defaultPrevented) throw new Error(`Unhandled ${eventType}`)
    }, type)
  }
  await page.locator('#job-name').fill('Keep this name')
  await expect(input).toBeDisabled()
  await expect(input).toHaveValue('v3_0_0.wav')
  await drag('#input-audio-path', [dry])
  await expect(input).toHaveValue('v3_0_0.wav')
  await drag('#job-name', [capture])
  await expect(save).toBeDisabled()
  await drag('#output-audio-path', [capture], 'dragover')
  await expect(page.locator('.file-picker-dragging')).toBeVisible()
  for (const [width, height, zoom] of [[1400, 950, 1], [1000, 700, 1], [1000, 700, 1.5]]) {
    await colabSize(width, height, zoom)
    await output.evaluate(el => el.scrollIntoView({ block: 'center' }))
    await captureRenderer(info, `audio-drop-${width}-${zoom}.png`)
  }
  await drag('#output-audio-path', [capture])
  await expect(page.locator('.file-picker-dragging')).toHaveCount(0)
  await expect(output).toHaveValue(capture)
  await expect(page.locator('#job-name')).toHaveValue('Keep this name')
  await expect(page.locator('#output-root-dir')).toHaveValue(dataPath.replaceAll('\\', '/'))
  await expect(save).toBeEnabled()
  await drag('#output-audio-path', [dry, capture])
  await expect(page.getByRole('alert')).toHaveText('Drop one audio file at a time.')
  await drag('#output-audio-path', [unsupported])
  await expect(page.getByRole('alert')).toContainText('WAV')
  await captureRenderer(info, 'audio-error-zoom.png')
  await output.evaluate(target => {
    const dataTransfer = new DataTransfer()
    dataTransfer.items.add(new File([''], 'no-disk-path.wav'))
    target.dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true, cancelable: true }))
  })
  await expect(page.getByRole('alert')).toContainText('Use Browse')
  await expect(output).toHaveValue(capture)
  await colabSize(1400, 950, 1)
  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
  }, dry)
  await page.locator('#output-audio-path + button').press('Enter')
  await expect(output).toHaveValue(dry)
  await expect(page.getByRole('alert')).toHaveCount(0)
  // Exercise Chromium's file-drop path and hit testing, without touching the desktop pointer.
  // After the zoom change the sticky section tabs can cover an in-view field's center.
  await output.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }))
  await waitForPropertyScroll()
  const { x, y } = await output.evaluate(el => {
    const bounds = el.getBoundingClientRect()
    const x = bounds.left + bounds.width / 2
    const y = bounds.top + bounds.height / 2
    if (document.elementFromPoint(x, y) !== el) throw new Error('Output field drop target is obscured')
    return { x, y }
  })
  const cdp = await page.context().newCDPSession(page)
  try {
    for (const type of ['dragEnter', 'dragOver', 'drop'] as const) {
      await cdp.send('Input.dispatchDragEvent', {
        type, x, y,
        data: { files: [capture], items: [], dragOperationsMask: 1 }
      })
    }
  } finally {
    await cdp.detach()
  }
  await expect(output).toHaveValue(capture)
  await page.getByRole('group', { name: 'Input audio source' }).getByText('Custom').click()
  await expect(save).toBeDisabled()
  await drag('#input-audio-path', [dry])
  await expect(input).toHaveValue(dry)
  await expect(save).toBeEnabled()
  await captureRenderer(info, 'audio-dropped.png')
  expect(await page.evaluate(() => window.namBot.jobs.listDrafts())).toEqual([])
  await save.click()
  await expect(page.locator('.draft-card')).toHaveCount(1)
  expect(await page.evaluate(() => window.namBot.jobs.listDrafts())).toEqual([expect.objectContaining({
    name: 'Keep this name', inputAudioIsDefault: false, inputAudioPath: dry, outputAudioPath: capture
  })])
  expect(errors).toEqual([])
})

test('job properties align inputs, preview filenames, and preserve edits through save', async ({}, info) => {
  await chooseMenu('File', 'New Job')
  const sections = page.getByRole('navigation', { name: 'Job editor sections' })
  await expect(sections.getByRole('button', { name: 'Name & audio', exact: true })).toHaveAttribute('aria-current', 'location')
  const output = join(dataPath, '6534 Pedals.wav')
  await writeFile(output, Buffer.alloc(44))
  await page.locator('#output-audio-path').fill(output)
  await page.getByRole('region', { name: 'Name & audio', exact: true }).getByRole('button', { name: 'Use Output Filename' }).click()
  await expect(page.locator('#job-name')).toHaveValue('6534 Pedals')
  const preview = page.getByLabel('Filename preview', { exact: true })
  await expect(preview).toHaveText('6534 Pedals.nam')
  await page.getByLabel('Append preset name', { exact: true }).check()
  await page.locator('#preset-select').selectOption(A1_STANDARD_PRESET_ID)
  await expect(preview).toHaveText('6534 Pedals - Standard WaveNet.nam')
  await page.getByLabel('Append final ESR', { exact: true }).check()
  await expect(preview).toHaveText('6534 Pedals - Standard WaveNet - ESR [pending].nam')
  await page.getByRole('button', { name: 'Fixed epochs', exact: true }).click()
  await page.locator('#epochs').fill('42')
  await page.getByRole('group', { name: 'Latency mode' }).getByRole('button', { name: 'Manual', exact: true }).click()
  await page.locator('#latency-samples').fill('128')
  await page.locator('#meta-name').fill('Embedded label')
  await expect(preview).toHaveText('6534 Pedals - Standard WaveNet - ESR [pending].nam')

  await sections.getByRole('button', { name: 'Metadata', exact: true }).click()
  await waitForPropertyScroll()
  await expect(page.locator('#job-metadata-heading')).toBeFocused()
  await expect(sections.getByRole('button', { name: 'Metadata', exact: true })).toHaveAttribute('aria-current', 'location')
  await expect.poll(() => page.evaluate(() => {
    const name = document.querySelector('#meta-name')!.getBoundingClientRect()
    const author = document.querySelector('#meta-modeled-by')!.getBoundingClientRect()
    return Math.abs(name.top - author.top) < 1 && Math.abs(name.height - author.height) < 1
  })).toBe(true)
  await page.locator('#meta-name').focus()
  await page.keyboard.press('Tab')
  const useName = page.getByRole('region', { name: 'Metadata', exact: true }).getByRole('button', { name: 'Use Output Filename' })
  await expect(useName).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page.locator('#meta-name')).toHaveValue('6534 Pedals')
  await page.keyboard.press('Tab')
  await expect(page.locator('#meta-modeled-by')).toBeFocused()
  await page.locator('#meta-modeled-by').fill('Dave Otero')
  await captureRenderer(info, 'job-metadata-alignment.png')
  await sections.getByRole('button', { name: 'Model output', exact: true }).click()
  await waitForPropertyScroll()
  await expect(page.locator('#job-model-output-heading')).toBeFocused()
  await expect(sections.getByRole('button', { name: 'Model output', exact: true })).toHaveAttribute('aria-current', 'location')
  await expect(page.getByRole('checkbox', { name: 'Save training image (PNG)', exact: true })).not.toBeChecked()
  await expect(page.getByRole('checkbox', { name: 'Save interactive report (HTML)', exact: true })).not.toBeChecked()
  await page.getByRole('checkbox', { name: 'Save training image (PNG)', exact: true }).check()
  await page.getByRole('checkbox', { name: 'Save interactive report (HTML)', exact: true }).check()
  await expect.poll(() => page.evaluate(() => {
    const label = document.querySelector('#model-filename-preview-label')!.getBoundingClientRect()
    const filename = document.querySelector('.model-filename-output')!.getBoundingClientRect()
    return filename.left > label.right && Math.abs(filename.top - label.top) < 8
  })).toBe(true)
  await captureRenderer(info, 'job-model-output.png')
  await sections.getByRole('button', { name: 'Name & audio', exact: true }).click()
  await waitForPropertyScroll()
  await expect(sections.getByRole('button', { name: 'Name & audio', exact: true })).toHaveAttribute('aria-current', 'location')
  await captureRenderer(info, 'job-audio-training.png')
  await sections.getByRole('button', { name: 'Training', exact: true }).click()
  await waitForPropertyScroll()
  await expect(sections.getByRole('button', { name: 'Training', exact: true })).toHaveAttribute('aria-current', 'location')
  await page.locator('.job-editor-workspace').evaluate(element => { element.scrollTop = element.scrollHeight })
  await expect(sections.getByRole('button', { name: 'Metadata', exact: true })).toHaveAttribute('aria-current', 'location')
  await page.locator('.job-editor-workspace').evaluate(element => { element.scrollTop = 0 })
  await expect(sections.getByRole('button', { name: 'Name & audio', exact: true })).toHaveAttribute('aria-current', 'location')
  await expect(sections.locator('[aria-current]')).toHaveCount(1)
  await page.locator('.workspace-toolbar').getByRole('button', { name: 'Save Job', exact: true }).click()
  await page.locator('.draft-card').getByRole('button', { name: 'Edit', exact: true }).click()
  await expect(preview).toHaveText('6534 Pedals - Standard WaveNet - ESR [pending].nam')
  await expect(page.locator('#epochs')).toHaveValue('42')
  await expect(page.locator('#latency-samples')).toHaveValue('128')
  await expect(page.locator('#meta-modeled-by')).toHaveValue('Dave Otero')
  await expect(page.getByRole('checkbox', { name: 'Save training image (PNG)', exact: true })).toBeChecked()
  await expect(page.getByRole('checkbox', { name: 'Save interactive report (HTML)', exact: true })).toBeChecked()
  await expect(page.locator('.workspace-toolbar').getByRole('button', { name: 'Save Job', exact: true })).toBeDisabled()

  await app.evaluate(({ BrowserWindow }) => { const window = BrowserWindow.getAllWindows()[0]; window.setSize(1000, 700); window.webContents.setZoomFactor(1.5) })
  await assertSafeArea()
  await sections.getByRole('button', { name: 'Metadata', exact: true }).click()
  await waitForPropertyScroll()
  await expect.poll(() => page.locator('.job-editor-workspace').evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true)
  await expect(useName).toBeInViewport()
  await expect(sections.getByRole('button', { name: 'Metadata', exact: true })).toHaveAttribute('aria-current', 'location')
  await captureRenderer(info, 'job-metadata-small.png')
  await sections.getByRole('button', { name: 'Model output', exact: true }).click()
  await waitForPropertyScroll()
  await expect(sections.getByRole('button', { name: 'Model output', exact: true })).toHaveAttribute('aria-current', 'location')
  await captureRenderer(info, 'job-model-output-small.png')
  await page.getByRole('checkbox', { name: 'Save interactive report (HTML)', exact: true }).scrollIntoViewIfNeeded()
  await captureRenderer(info, 'job-report-options-small.png')
  await sections.getByRole('button', { name: 'Name & audio', exact: true }).click()
  await waitForPropertyScroll()
  await expect(sections.getByRole('button', { name: 'Name & audio', exact: true })).toHaveAttribute('aria-current', 'location')
  await captureRenderer(info, 'job-audio-small.png')
  expect(errors).toEqual([])
})

test('property section navigation animates, tracks manual scrolling, and respects reduced motion', async () => {
  await chooseMenu('File', 'New Job')
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  const editor = page.locator('.property-workspace')
  const sections = page.getByRole('navigation', { name: 'Job editor sections' })
  await editor.evaluate(element => {
    element.setAttribute('data-scroll-samples', '[]')
    element.addEventListener('scroll', () => {
      const samples: number[] = JSON.parse(element.getAttribute('data-scroll-samples') || '[]')
      samples.push(element.scrollTop)
      element.setAttribute('data-scroll-samples', JSON.stringify(samples))
    })
  })
  await sections.getByRole('button', { name: 'Metadata', exact: true }).click()
  await waitForPropertyScroll()
  expect(await editor.evaluate(element => new Set(JSON.parse(element.getAttribute('data-scroll-samples') || '[]')).size)).toBeGreaterThan(3)
  await expect(sections.getByRole('button', { name: 'Metadata', exact: true })).toHaveAttribute('aria-current', 'location')
  await page.locator('#job-metadata-heading').press(process.platform === 'darwin' ? 'Meta+ArrowUp' : 'Control+Home')
  await waitForPropertyScroll()
  await expect(sections.getByRole('button', { name: 'Name & audio', exact: true })).toHaveAttribute('aria-current', 'location')
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await editor.evaluate(element => element.setAttribute('data-scroll-samples', '[]'))
  await sections.getByRole('button', { name: 'Metadata', exact: true }).click()
  await waitForPropertyScroll()
  expect(await editor.evaluate(element => new Set(JSON.parse(element.getAttribute('data-scroll-samples') || '[]')).size)).toBeLessThanOrEqual(2)
  await expect(page.locator('#job-metadata-heading')).toBeFocused()
  expect(errors).toEqual([])
})

test('Jobs search preserves frozen presets, queue positions, and hidden jobs', async ({}, info) => {
  await chooseMenu('Navigate', 'Jobs')
  const search = page.getByRole('searchbox', { name: 'Search jobs' })
  await expect(page.locator('#jobs-queue .job-card')).toHaveCount(2)
  await search.fill(' LEAD RECIPE ')
  await expect(page.locator('#jobs-queue .job-card')).toHaveCount(1)
  await expect(page.getByText('Waiting in queue - 2 of 2', { exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Unqueue All', exact: true })).toBeDisabled()
  await expect(page.getByRole('button', { name: 'Unqueue', exact: true })).toBeEnabled()
  await expect(page.locator('#jobs-queue .job-card')).not.toHaveAttribute('role', 'button')
  await captureRenderer(info, 'jobs-search.png')
  await search.fill('Clean-capture.wav')
  await expect(page.getByText('Next to train - 1 of 2', { exact: true })).toBeVisible()
  await search.fill('archive')
  await expect(page.locator('#jobs-finished .job-card')).toHaveCount(1)
  await expect(page.getByRole('button', { name: 'Clear Finished', exact: true })).toBeDisabled()
  expect(await page.evaluate(() => window.namBot.jobs.listQueue())).toEqual(['search-0', 'search-1', 'search-2'].map(jobId => expect.objectContaining({ jobId })))
  await page.getByRole('button', { name: 'Clear search', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Unqueue All', exact: true })).toBeEnabled()
  await expect(page.getByRole('button', { name: 'Clear Finished', exact: true })).toBeEnabled()
  await app.evaluate(({ BrowserWindow }) => { const window = BrowserWindow.getAllWindows()[0]; window.setSize(1000, 700); window.webContents.setZoomFactor(1.5) })
  await expect(search).toBeInViewport()
  await expect.poll(() => page.locator('.jobs-workspace').evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true)
  await captureRenderer(info, 'jobs-search-small.png')
  expect(errors).toEqual([])
})

test('preset property sections preserve overrides, import mode, and edits', async ({}, info) => {
  await chooseMenu('File', 'New Preset')
  const toolbar = page.locator('.workspace-toolbar')
  const sections = page.getByRole('navigation', { name: 'Preset editor sections' })
  await page.locator('#preset-name').fill('Property sheet preset')
  await page.locator('#preset-author-name').fill('Studio author')
  const modeControls = toolbar.getByRole('group', { name: 'Preset editor mode' })
  await expect(toolbar.locator('.workspace-heading-group').getByRole('group', { name: 'Preset editor mode' })).toBeVisible()
  const primaryAction = toolbar.locator('.preset-primary-action')
  await primaryAction.evaluate(element => element.setAttribute('data-stable-action', 'original'))
  const manualActionBox = await primaryAction.boundingBox()
  const manualControlsBox = await modeControls.boundingBox()
  await modeControls.getByRole('button', { name: 'Import JSON', exact: true }).click()
  await expect(primaryAction).toHaveText('Apply JSON')
  await expect(primaryAction).toBeDisabled()
  await expect(primaryAction).toHaveAttribute('data-stable-action', 'original')
  expect(await primaryAction.boundingBox()).toEqual(manualActionBox)
  expect(await modeControls.boundingBox()).toEqual(manualControlsBox)
  await captureRenderer(info, 'preset-import-toolbar.png')
  await modeControls.getByRole('button', { name: 'Manual Editor', exact: true }).click()
  await expect(primaryAction).toHaveText('Save Preset')
  await expect(page.locator('#preset-name')).toHaveValue('Property sheet preset')
  await sections.getByRole('button', { name: 'Architecture', exact: true }).click()
  await waitForPropertyScroll()
  await expect(page.locator('#preset-architecture-section-heading')).toBeFocused()
  await page.locator('#preset-architecture-version').selectOption('a1')
  await sections.getByRole('button', { name: 'Training', exact: true }).click()
  await waitForPropertyScroll()
  await page.locator('#preset-epochs').fill('42')
  await page.locator('#preset-batch-size').fill('32')
  await captureRenderer(info, 'preset-training.png')
  await sections.getByRole('button', { name: 'Overrides', exact: true }).click()
  await waitForPropertyScroll()
  await page.locator('#preset-learning-json').fill('{')
  await expect(toolbar.getByRole('button', { name: 'Save Preset', exact: true })).toBeDisabled()
  await page.locator('#preset-learning-json').fill('{"trainer":{"max_epochs":77}}')
  await expect(page.locator('#preset-epochs')).toBeDisabled()
  await expect(page.locator('#preset-epochs')).toHaveValue('77')
  await captureRenderer(info, 'preset-overrides.png')
  await toolbar.getByRole('button', { name: 'Import JSON', exact: true }).click()
  await page.locator('#import-preset-json').fill('{"learning":{"trainer":{"max_epochs":88}}}')
  await toolbar.getByRole('button', { name: 'Apply JSON', exact: true }).click()
  await expect(page.locator('#preset-name')).toHaveValue('Property sheet preset')
  await expect(page.locator('#preset-author-name')).toHaveValue('Studio author')
  await expect(page.locator('#preset-epochs')).toHaveValue('88')
  await sections.getByRole('button', { name: 'Preset', exact: true }).click()
  await captureRenderer(info, 'preset-information.png')
  await app.evaluate(({ BrowserWindow }) => { const window = BrowserWindow.getAllWindows()[0]; window.setSize(1000, 700); window.webContents.setZoomFactor(1.5) })
  await sections.getByRole('button', { name: 'Training', exact: true }).click()
  await waitForPropertyScroll()
  await expect.poll(() => page.locator('.property-workspace').evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true)
  await captureRenderer(info, 'preset-training-small.png')
  await toolbar.getByRole('button', { name: 'Save Preset', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Property sheet preset', exact: true })).toBeVisible()
  expect(errors).toEqual([])
})

test('preset stopping defaults survive sharing and allow stable job overrides', async ({}, info) => {
  await chooseMenu('File', 'New Preset')
  const toolbar = page.locator('.workspace-toolbar')
  await page.locator('#preset-name').fill('Auto studio recipe')
  const sections = page.getByRole('navigation', { name: 'Preset editor sections' })
  await sections.getByRole('button', { name: 'Training', exact: true }).click()
  const mode = page.getByRole('region', { name: 'Training mode settings', exact: true })
  await expect(mode.getByRole('group', { name: 'Training mode', exact: true }).getByRole('button'))
    .toHaveText(['Auto convergence', 'Fixed epochs', 'Last used'])
  await expect(mode.getByRole('button', { name: 'Last used', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await mode.getByRole('button', { name: 'Auto convergence', exact: true }).click()
  await mode.getByRole('button', { name: 'Obsessive', exact: true }).click()
  await page.locator('#preset-training-mode-cap').fill('3200')
  await mode.getByRole('button', { name: 'Fixed epochs', exact: true }).click()
  await page.locator('#preset-epochs').fill('321')
  await mode.getByRole('button', { name: 'Auto convergence', exact: true }).click()
  await expect(page.locator('#preset-training-mode-cap')).toHaveValue('3200')
  await page.locator('#preset-learning-rate-decay').fill('0')
  await expect(page.locator('#preset-learning-rate-decay')).toHaveValue('0')
  await mode.scrollIntoViewIfNeeded()
  await captureRenderer(info, 'preset-convergence.png')
  for (const zoom of [1, 1.5]) {
    await app.evaluate(({ BrowserWindow }, factor) => {
      const window = BrowserWindow.getAllWindows()[0]
      window.setSize(1000, 700)
      window.webContents.setZoomFactor(factor)
    }, zoom)
    await mode.scrollIntoViewIfNeeded()
    await expect.poll(() => page.locator('.property-workspace').evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true)
    await captureRenderer(info, `preset-convergence-${zoom}.png`)
  }
  await app.evaluate(({ BrowserWindow }) => {
    const window = BrowserWindow.getAllWindows()[0]
    window.webContents.setZoomFactor(1)
    window.setSize(1400, 950)
  })
  await sections.getByRole('button', { name: 'Loss & levels', exact: true }).click()
  await captureRenderer(info, 'preset-loss.png')
  await toolbar.getByRole('button', { name: 'Save Preset', exact: true }).click()
  const saved = (await page.evaluate(() => window.namBot.presets.list())).map(normalizeTrainingPreset).find(preset => preset.name === 'Auto studio recipe')
  if (!saved) throw new Error('Missing saved preset')
  expect(saved.stopping).toEqual({ mode: 'convergence', level: 'thorough', maxEpochs: 3200 })
  expect(saved.values.learningRateDecay).toBe(0)
  const presetCard = page.locator('.preset-library-row').filter({ has: page.getByRole('heading', { name: saved.name, exact: true }) })
  await presetCard.getByRole('button', { name: 'Show More', exact: true }).click()
  await expect(presetCard).toContainText('Auto convergence · Obsessive')
  await expect(presetCard).toContainText('3200')
  await presetCard.locator('.preset-card-details').scrollIntoViewIfNeeded()
  await captureRenderer(info, 'preset-convergence-library.png')
  const exportPath = join(dataPath, 'auto-studio.nam-bot-preset.json')
  await app.evaluate(({ dialog }, filePath) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath })
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [filePath] })
  }, exportPath)
  await page.evaluate(preset => window.namBot.presets.exportPreset(preset), saved)
  expect(JSON.parse(await readFile(exportPath, 'utf8')).stopping).toEqual(saved.stopping)
  const imported = await page.evaluate(() => window.namBot.presets.importPreset())
  expect(normalizeTrainingPreset(imported).stopping).toEqual(saved.stopping)
  await page.evaluate(async preset => {
    const settings = await window.namBot.settings.get()
    if (!settings || typeof settings !== 'object') throw new Error('Missing settings')
    await window.namBot.settings.save({ ...settings, defaultPresetId: preset.id })
  }, saved)
  await page.reload()
  await chooseMenu('File', 'New Job')
  await expect(page.locator('#preset-select')).toHaveValue(saved.id)
  await expect(page.locator('#job-training-cap')).toHaveValue('3200')
  await expect(page.getByRole('button', { name: 'Obsessive', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await page.getByRole('button', { name: 'Fixed epochs', exact: true }).click()
  await page.locator('#epochs').fill('555')
  await page.locator('#preset-select').selectOption(DEFAULT_PRESET_ID)
  await expect(page.locator('#epochs')).toHaveValue('555')
  await page.locator('#preset-select').selectOption(saved.id)
  await expect(page.locator('#epochs')).toHaveValue('555')
  await page.getByRole('button', { name: 'Use preset', exact: true }).click()
  await expect(page.locator('#job-training-cap')).toHaveValue('3200')
  const output = join(dataPath, 'Preset capture.wav')
  await writeFile(output, Buffer.alloc(44))
  await page.locator('#output-audio-path').fill(output)
  await page.getByRole('region', { name: 'Name & audio', exact: true }).getByRole('button', { name: 'Use Output Filename' }).click()
  await toolbar.getByRole('button', { name: 'Save Job', exact: true }).click()
  await page.evaluate(preset => window.namBot.presets.save({ ...preset, stopping: { mode: 'fixed', level: 'balanced', maxEpochs: null } }), saved)
  await page.reload()
  await page.locator('.draft-card').getByRole('button', { name: 'Edit', exact: true }).click()
  await expect(page.locator('#job-training-cap')).toHaveValue('3200')
  await expect(page.getByRole('button', { name: 'Obsessive', exact: true })).toHaveAttribute('aria-pressed', 'true')
  expect(errors).toEqual([])
})

test('Diagnostics and Setup Guide share section navigation and command styling', async ({}, info) => {
  await chooseMenu('Navigate', 'Diagnostics')
  const toolbar = page.locator('.workspace-toolbar')
  const diagnosticsNav = page.getByRole('navigation', { name: 'Diagnostics sections' })
  await expect(toolbar.getByRole('heading', { name: 'Diagnostics', exact: true })).toHaveCount(1)
  await expect(diagnosticsNav.getByRole('button')).toHaveText(['Overview', 'Actions', 'Checks', 'Details'])
  await diagnosticsNav.getByRole('button', { name: 'Actions', exact: true }).click()
  await waitForPropertyScroll()
  await expect(page.locator('#diagnostics-actions-heading')).toBeFocused()
  await expect(page.getByText('Conda is not reachable', { exact: true })).toBeVisible()
  await page.evaluate(() => {
    Object.defineProperty(navigator.clipboard, 'writeText', { configurable: true, value: async (text: string): Promise<void> => { document.body.dataset.copiedCommand = text } })
  })
  await page.getByRole('button', { name: 'Copy Find Conda', exact: true }).click()
  await expect(page.locator('body')).toHaveAttribute('data-copied-command', process.platform === 'win32' ? 'where.exe conda' : 'which conda')
  await captureRenderer(info, 'diagnostics-actions.png')
  await diagnosticsNav.getByRole('button', { name: 'Checks', exact: true }).click()
  await waitForPropertyScroll()
  await expect(page.locator('#diagnostics-checks-heading')).toBeFocused()
  await expect(diagnosticsNav.getByRole('button', { name: 'Checks', exact: true })).toHaveCSS('background-color', 'rgb(48, 48, 55)')
  await captureRenderer(info, 'diagnostics-checks.png')
  await diagnosticsNav.getByRole('button', { name: 'Details', exact: true }).click()
  await waitForPropertyScroll()
  await page.getByRole('button', { name: 'Show Details', exact: true }).click()
  await page.getByRole('button', { name: 'Show Raw JSON', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Copy Raw Diagnostics JSON', exact: true })).toBeVisible()
  await toolbar.getByRole('button', { name: 'Re-check All', exact: true }).click()
  await expect(toolbar.getByRole('button', { name: 'Re-check All', exact: true })).toBeEnabled()
  await app.evaluate(({ BrowserWindow }) => { const window = BrowserWindow.getAllWindows()[0]; window.setSize(1000, 700); window.webContents.setZoomFactor(1.5) })
  await diagnosticsNav.getByRole('button', { name: 'Checks', exact: true }).click()
  await waitForPropertyScroll()
  await expect.poll(() => page.locator('.property-workspace').evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true)
  await captureRenderer(info, 'diagnostics-checks-small.png')

  // Set zoom independently on each route: Electron CDP can retain stale input
  // scaling after a hash navigation while zoomed, despite correct DOM hit regions.
  await app.evaluate(({ BrowserWindow }) => { const window = BrowserWindow.getAllWindows()[0]; window.setSize(1400, 950); window.webContents.setZoomFactor(1) })
  await chooseMenu('Help', 'Setup Guide')
  const guideNav = page.getByRole('navigation', { name: 'Setup guide sections' })
  await expect(guideNav.getByRole('button')).toHaveText(['Existing setup', 'New environment', 'Google Colab', 'Links'])
  await guideNav.getByRole('button', { name: 'Google Colab', exact: true }).click()
  await waitForPropertyScroll()
  await expect(page.locator('#guide-colab-heading')).toBeFocused()
  // No Google sign-in exists in the test profile, and the guide says so instead of failing.
  await expect(page.locator('section[aria-labelledby="guide-colab-heading"]')).toContainText('You are not signed in to Google yet.')
  const resources = page.getByRole('link', { name: 'Check in Colab', exact: true })
  await expect(resources).toHaveAttribute('href', COLAB_RESOURCES_URL)
  await expect(resources).toHaveAttribute('rel', 'noopener noreferrer')
  await expect(resources).toHaveAttribute('target', '_blank')
  await expect(resources.locator('..')).toContainText('Runtime → View resources. Use the same Google account')
  await resources.scrollIntoViewIfNeeded()
  await captureRenderer(info, 'guide-paid-link.png')
  await guideNav.getByRole('button', { name: 'New environment', exact: true }).click()
  await waitForPropertyScroll()
  await expect(page.locator('#guide-new-heading')).toBeFocused()
  await page.getByRole('button', { name: /^NVIDIA CUDA/ }).click()
  await expect(page.getByRole('button', { name: /^NVIDIA CUDA/ })).toHaveAttribute('aria-pressed', 'true')
  await guideNav.getByRole('button', { name: 'New environment', exact: true }).click()
  await captureRenderer(info, 'setup-guide.png')
  await app.evaluate(({ BrowserWindow }) => { const window = BrowserWindow.getAllWindows()[0]; window.setSize(1000, 700); window.webContents.setZoomFactor(1.5) })
  await guideNav.getByRole('button', { name: 'New environment', exact: true }).click()
  await expect.poll(() => page.locator('.property-workspace').evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true)
  await captureRenderer(info, 'setup-guide-small.png')
  await guideNav.getByRole('button', { name: 'Links', exact: true }).click()
  await waitForPropertyScroll()
  await expect(page.locator('#guide-links-heading')).toBeFocused()
  await expect(guideNav.getByRole('button', { name: 'Links', exact: true })).toHaveAttribute('aria-current', 'location')
  expect(errors).toEqual([])
})

test('Setup Guide reading roles match across all sections and hardware paths', async ({}, info) => {
  await chooseMenu('Help', 'Setup Guide')
  const nav = page.getByRole('navigation', { name: 'Setup guide sections' })
  for (const hardware of ['Intel Mac', 'Apple Silicon', 'AMD ROCm', 'NVIDIA CUDA', 'Standard / CPU']) {
    const choice = page.getByRole('button', { name: hardware })
    await choice.click()
    await expect(choice).toHaveAttribute('aria-pressed', 'true')
    const roles = await page.locator('.guide-content > p, .guide-content li').evaluateAll(elements =>
      [...new Set(elements.map(el => {
        const style = getComputedStyle(el)
        return [style.fontSize, style.lineHeight, style.color].join(' ')
      }))])
    expect(roles).toEqual(['14px 21px rgb(244, 244, 245)'])
  }
  for (const [width, height, zoom] of [[1400, 950, 1], [1000, 700, 1], [1000, 700, 1.5]]) {
    await colabSize(width, height, zoom)
    for (const name of ['Existing setup', 'New environment', 'Google Colab', 'Links']) {
      await nav.getByRole('button', { name, exact: true }).click()
      await captureRenderer(info, `${name.replace(' ', '-')}-${width}-${zoom}.png`)
      expect(await page.locator('.property-workspace').evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    }
  }
  expect(errors).toEqual([])
})

async function mockColabAccount(): Promise<void> {
  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler('colab:listGpuOptions')
    ipcMain.handle('colab:listGpuOptions', () => [
      { id: 'auto', label: 'Automatic (recommended)', eligible: true, computeUnitsPerHour: 2.73 },
      { id: 'T4', label: 'T4', eligible: true, computeUnitsPerHour: 1.32 },
      { id: 'L4', label: 'L4', eligible: true, computeUnitsPerHour: 2.73 },
      { id: 'A100', label: 'A100', eligible: false, computeUnitsPerHour: null }
    ])
  })
}

async function colabSize(width: number, height: number, zoom: number): Promise<void> {
  await app.evaluate(({ BrowserWindow, nativeTheme }, size) => {
    const win = BrowserWindow.getAllWindows()[0]
    nativeTheme.themeSource = size.zoom > 1 ? 'light' : 'dark'
    win.setSize(size.width, size.height)
    win.webContents.setZoomFactor(size.zoom)
  }, { width, height, zoom })
  await expect.poll(() => page.evaluate(() => {
    return [...document.querySelectorAll('.app-status-bar,.workspace-content > .layout-main,.status-default,.status-current-job,.status-run,.status-location')]
      .every(el => el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().bottom <= innerHeight + 1)
  })).toBe(true)
}

async function captureLocationSizes(info: TestInfo, label: 'Training location', stem: string): Promise<void> {
  const group = page.getByRole('group', { name: label, exact: true })
  await expect(group.getByRole('button')).toHaveCount(3)
  for (const name of ['This computer', 'Google Colab', 'Both']) {
    await expect(group.getByRole('button', { name, exact: true })).toBeVisible()
  }
  await expect(group.locator('[aria-pressed="true"]')).toHaveCount(1)
  for (const [width, height, zoom] of [[1400, 950, 1], [1000, 700, 1], [1000, 700, 1.5]]) {
    await colabSize(width, height, zoom)
    await group.evaluate(element => element.scrollIntoView({ block: 'center' }))
    await waitForPropertyScroll()
    expect(await group.evaluate(element => {
      const bounds = element.getBoundingClientRect()
      return bounds.left >= 0 && bounds.right <= innerWidth + 1 && [...element.querySelectorAll('button')].every(button =>
        button.scrollWidth <= button.clientWidth + 1 && button.getBoundingClientRect().right <= bounds.right + 1)
    })).toBe(true)
    await captureRenderer(info, `${stem}-${width}-${zoom}.png`)
  }
  await colabSize(1400, 950, 1)
}

test('Colab GPU options recover after offline startup, Retry and reconnect', async ({}, info) => {
  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler('colab:listGpuOptions')
    ipcMain.handle('colab:listGpuOptions', () => { throw new Error('Offline') })
  })
  await page.getByText('Set up Colab').click()
  await expect(page.locator('#colab-gpu')).toHaveCount(0)
  await page.getByRole('button', { name: 'Sign in with Google', exact: true }).click()
  const retry = page.getByRole('button', { name: 'Retry', exact: true })
  await expect(retry).toBeVisible()
  const auto = page.locator('#colab-gpu option[value="auto"]')
  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler('colab:listGpuOptions')
    ipcMain.handle('colab:listGpuOptions', () => [
      { id: 'auto', label: 'Automatic (unavailable)', eligible: false, computeUnitsPerHour: null }
    ])
  })
  await retry.click()
  const empty = page.getByText('Google offered no eligible GPUs for a new session.')
  await expect(empty).toBeVisible()
  await expect(page.locator('#colab-gpu')).toBeDisabled()
  await expect(auto).toHaveText('Automatic (unavailable)')
  await expect(auto).toBeDisabled()
  for (const [width, height, zoom] of [[1400, 950, 1], [1000, 700, 1], [1000, 700, 1.5]]) {
    await colabSize(width, height, zoom)
    await empty.scrollIntoViewIfNeeded()
    await captureRenderer(info, `empty-gpu-${width}-${zoom}.png`)
  }
  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler('colab:listGpuOptions')
    ipcMain.handle('colab:listGpuOptions', () => [
      { id: 'auto', label: 'Automatic', eligible: false, computeUnitsPerHour: null },
      { id: 'A100', label: 'A100', eligible: true, computeUnitsPerHour: 10 }
    ])
  })
  await retry.click()
  await expect(retry).toHaveCount(0)
  await expect(page.locator('#colab-gpu')).toBeEnabled()
  await expect(auto).toBeDisabled()
  await expect(auto).toHaveText('Automatic (unavailable)')
  await expect(page.locator('#colab-gpu option[value="A100"]')).toBeEnabled()
  for (const [width, height, zoom] of [[1400, 950, 1], [1000, 700, 1], [1000, 700, 1.5]]) {
    await colabSize(width, height, zoom)
    await page.getByText('Automatic needs an eligible', { exact: false }).scrollIntoViewIfNeeded()
    await captureRenderer(info, `manual-gpu-${width}-${zoom}.png`)
  }
  await mockColabAccount()
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect(auto).toBeEnabled()
  await expect(page.locator('#colab-gpu option[value="L4"]')).toBeEnabled()
  await expect(page.getByText('Automatic needs an eligible', { exact: false })).toHaveCount(0)
})

async function checkComputeHelp(info: TestInfo, stem: string): Promise<void> {
  const expected = 'https://colab.research.google.com/notebooks/welcome.ipynb'
  const trigger = page.getByRole('button', { name: 'About compute unit balance', exact: true })
  const help = page.locator('.colab-compute-help:popover-open')
  const link = help.getByRole('link', { name: 'Check in Colab' })
  // Verify the actual main-process allowlist and browser handoff without launching a browser.
  await app.evaluate(({ shell }) => {
    delete process.env.NAM_BOT_TEST_LINK
    shell.openExternal = async (url: string): Promise<void> => { process.env.NAM_BOT_TEST_LINK = url }
  })
  await trigger.click()
  await expect(help).toBeVisible()
  await expect(help).toContainText('Runtime → View resources. Use the same Google account as NAM-BOT.')
  await expect(link).toHaveAttribute('href', expected)
  await expect(link).toHaveAttribute('target', '_blank')
  await expect(link).toHaveAttribute('rel', 'noopener noreferrer')
  await page.keyboard.press('Tab')
  await expect(link).toBeFocused()
  await page.keyboard.press('Enter')
  await expect.poll(() => app.evaluate(() => process.env.NAM_BOT_TEST_LINK)).toBe(expected)
  await page.keyboard.press('Escape')
  await expect(help).toHaveCount(0)
  await expect(trigger).toBeFocused()
  for (const [width, height, zoom] of [[1400, 950, 1], [1000, 700, 1], [1000, 700, 1.5]]) {
    await colabSize(width, height, zoom)
    await trigger.evaluate(el => el.scrollIntoView({ block: 'center' }))
    await waitForPropertyScroll()
    await trigger.press('Enter')
    await expect(help).toBeInViewport({ ratio: 0.99 })
    await captureRenderer(info, `${stem}-help-${width}-${zoom}.png`)
    await page.keyboard.press('Escape')
    await expect(help).toHaveCount(0)
    await expect(page.locator('.queue-card-details')).toHaveCount(0)
  }
  await colabSize(1400, 950, 1)
}

test('Colab settings synchronize with the live queue location and leave editors untouched', async ({}, info) => {
  await mockColabAccount()
  await colabSize(1400, 950, 1)
  const tile = page.locator('.diagnostic-summary-card').filter({ hasText: 'Google Colab' })
  await expect(tile).toContainText('Not connected')
  await tile.scrollIntoViewIfNeeded()
  await captureRenderer(info, 'dashboard-disconnected.png')
  await tile.getByText('Set up Colab').click()
  await expect(page.locator('#settings-colab-heading')).toBeFocused()
  const location = page.getByRole('group', { name: 'Training location', exact: true })
  const localDefault = location.getByRole('button', { name: 'This computer' })
  const cloudDefault = location.getByRole('button', { name: 'Google Colab' })
  await expect(localDefault).toBeEnabled()
  await expect(localDefault).toHaveAttribute('aria-pressed', 'true')
  await expect(cloudDefault).toBeDisabled()
  await expect(location.getByRole('button', { name: 'Both' })).toBeDisabled()
  await captureLocationSizes(info, 'Training location', 'settings-signed-out')
  await chooseMenu('File', 'New Job')
  const target = page.getByRole('group', { name: 'Train on', exact: true })
  await expect(target).toHaveCount(0)
  await page.locator('#job-name').fill('Keep this draft')
  await page.getByRole('navigation', { name: 'Job editor sections' }).getByRole('button', { name: 'Training', exact: true }).click()
  await captureRenderer(info, 'job-sign-in.png')
  await page.locator('.status-default').click()
  await page.getByRole('button', { name: 'Sign in with Google', exact: true }).click()
  await expect(page.locator('#status-training-location').getByRole('button', { name: 'Both' })).toBeEnabled()
  await page.keyboard.press('Escape')
  await expect(page.locator('#job-name')).toHaveValue('Keep this draft')
  const output = join(dataPath, 'local.wav')
  await writeFile(output, Buffer.alloc(44))
  await page.locator('#output-audio-path').fill(output)
  const toolbar = page.locator('.workspace-toolbar')
  await toolbar.getByRole('button', { name: 'Save Job', exact: true }).click()
  await expect(page.locator('.draft-card')).toHaveCount(1)
  await chooseMenu(await settingsMenu(), 'Settings')
  await page.getByRole('navigation', { name: 'Settings sections' }).getByRole('button', { name: 'Google Colab', exact: true }).click()
  await expect(localDefault).toHaveAttribute('aria-pressed', 'true')
  await expect(cloudDefault).toBeEnabled()
  await waitForPropertyScroll()
  await expect(page.locator('#colab-gpu option[value="auto"]')).toHaveText(['Automatic (recommended)'])
  await cloudDefault.press('Space')
  await expect(location.locator('[aria-pressed="true"]')).toHaveText('Google Colab')
  await expect(page.locator('.status-default')).toContainText('Training location: Google Colab')
  await expect.poll(() => page.evaluate(() => window.namBot.colab.getSettings())).toMatchObject({ trainingLocation: 'colab' })
  const help = page.getByRole('button', { name: 'About compute unit balance' })
  await checkComputeHelp(info, 'settings')
  await captureRenderer(info, 'settings-pro.png')
  await captureLocationSizes(info, 'Training location', 'settings-pro')
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('colab:auth-state', {
    status: 'signed-in', account: { email: 'studio@example.test', tier: 'free', signedInAt: '' }
  }))
  await expect(page.locator('#colab-keep-warm')).toBeDisabled()
  if (COLAB_FEATURES.parallelJobs) {
    await expect(page.locator('#colab-job-limit')).toBeDisabled()
    await expect(page.locator('#colab-job-limit')).toHaveValue('1')
  } else await expect(page.locator('#colab-job-limit')).toHaveCount(0)
  await expect(help).toHaveCount(0)
  await page.locator('#settings-colab-heading').scrollIntoViewIfNeeded()
  await captureRenderer(info, 'settings-free.png')
  await chooseMenu('Navigate', 'Dashboard')
  await toolbar.getByRole('button', { name: 'New job', exact: true }).click()
  await expect(target).toHaveCount(0)
  await toolbar.getByRole('button', { name: 'Cancel', exact: true }).click()
  const draft = page.locator('.draft-card')
  await draft.getByRole('button', { name: 'Edit', exact: true }).click()
  await expect(target).toHaveCount(0)
  await toolbar.getByRole('button', { name: 'Cancel', exact: true }).click()
  await toolbar.getByRole('button', { name: 'New Job', exact: true }).click()
  await expect(target).toHaveCount(0)
  await captureRenderer(info, 'job-connected.png')
  await expect(page.locator('.status-default')).toContainText('Training location: Google Colab')
  expect(errors).toEqual([])
})

test('Colab status picker preserves open edits and drafts across live changes', async ({}, info) => {
  await mockColabAccount()
  await colabSize(1400, 950, 1)
  await chooseMenu('File', 'New Job')
  const name = page.locator('#job-name')
  await name.fill('Leave this job local')
  const output = join(dataPath, 'local-picker.wav')
  await writeFile(output, Buffer.alloc(44))
  await page.locator('#output-audio-path').fill(output)
  const target = page.getByRole('group', { name: 'Train on', exact: true })
  const trigger = page.locator('.status-default')
  const picker = page.getByRole('group', { name: 'Training location' })
  const local = picker.getByRole('button', { name: 'This computer' })
  const cloud = picker.getByRole('button', { name: 'Google Colab' })
  const both = picker.getByRole('button', { name: 'Both' })
  await expect(page.getByRole('button', { name: /^Training location: This computer$/i })).toBeVisible()
  await trigger.press('Enter')
  await expect(trigger).toHaveAttribute('aria-expanded', 'true')
  await expect(local).toBeFocused()
  await expect(cloud).toBeDisabled()
  await expect(both).toBeDisabled()
  await captureRenderer(info, 'picker-signed-out.png')
  await picker.getByRole('button', { name: 'Sign in with Google' }).click()
  await expect(both).toBeEnabled()
  await expect(local).toHaveAttribute('aria-pressed', 'true')
  await local.press('ArrowDown')
  await expect(cloud).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(trigger).toBeFocused()
  await expect(trigger).toHaveAttribute('aria-expanded', 'false')
  await expect(trigger).toContainText('Training location: This computer')
  await expect(name).toHaveValue('Leave this job local')
  await colabSize(1000, 700, 1)
  await trigger.click()
  await captureRenderer(info, 'picker-connected.png')
  await cloud.click()
  await expect(trigger).toContainText('Training location: Google Colab')
  await expect(target).toHaveCount(0)
  await expect(name).toHaveValue('Leave this job local')
  await expect(page.getByRole('alertdialog')).toHaveCount(0)
  await page.locator('.workspace-toolbar').getByRole('button', { name: 'Save Job', exact: true }).click()
  await expect(page.locator('.draft-card')).toHaveCount(1)
  const drafts = await page.evaluate(() => window.namBot.jobs.listDrafts())
  await colabSize(1000, 700, 1.5)
  await trigger.press('Space')
  await expect(cloud).toBeFocused()
  await page.keyboard.press('ArrowDown')
  await expect(both).toBeFocused()
  await captureRenderer(info, 'picker-zoom.png')
  await page.keyboard.press('Enter')
  await expect(trigger).toBeFocused()
  await expect(trigger).toContainText('Training location: Both')
  expect(await page.evaluate(() => window.namBot.jobs.listDrafts())).toEqual(drafts)
  expect(await page.evaluate(() => window.namBot.jobs.listQueue())).toEqual([])
  await chooseMenu('File', 'New Job')
  await expect(target).toHaveCount(0)
  await trigger.click()
  await local.click()
  await expect(trigger).toContainText('Training location: This computer')
  await expect(target).toHaveCount(0)
  await trigger.click()
  await name.click()
  await expect(picker).toHaveCount(0)
  expect(errors).toEqual([])
})

test('Colab saved limit stays visible offline, reconnects and allows immediate downgrade', async ({}, info) => {
  test.skip(!COLAB_FEATURES.parallelJobs, 'The second Colab GPU is not offered in this build.')
  await mockColabAccount()
  await colabSize(1400, 950, 1)
  await page.getByText('Set up Colab').click()
  await page.getByRole('button', { name: 'Sign in with Google', exact: true }).click()
  const limit = page.locator('#colab-job-limit')
  const hint = page.locator('#colab-limit-hint')
  await expect(limit).toBeEnabled()
  await limit.selectOption('2')
  await expect.poll(() => page.evaluate(() => window.namBot.colab.getSettings())).toMatchObject({ maxSimultaneousJobs: 2 })
  const auth = await page.evaluate(() => window.namBot.colab.getAuthState())
  if (auth.status !== 'signed-in') throw new Error('Expected the simulated paid sign-in')
  const offline = async (): Promise<void> => {
    await app.evaluate(({ BrowserWindow, ipcMain }, account) => {
      ipcMain.removeHandler('colab:listGpuOptions')
      ipcMain.handle('colab:listGpuOptions', () => { throw new Error('Offline') })
      BrowserWindow.getAllWindows()[0].webContents.send('colab:auth-state', { status: 'signed-in', account: { ...account, tier: 'unknown' } })
    }, auth.account)
    await expect(page.getByText('Plan unknown', { exact: true })).toBeVisible()
    await expect(limit).toHaveValue('2')
    await expect(limit).toBeEnabled()
    await expect(hint).toContainText('Saved: 2. Limited to 1')
    await expect(hint).toContainText('automatically')
    await expect(page.getByText('Could not list GPUs:', { exact: false })).toBeVisible()
  }
  const reconnect = async (): Promise<void> => {
    await app.evaluate(({ BrowserWindow, ipcMain }, paid) => {
      ipcMain.removeHandler('colab:listGpuOptions')
      let sent = false
      ipcMain.handle('colab:listGpuOptions', () => {
        if (!sent) BrowserWindow.getAllWindows()[0].webContents.send('colab:auth-state', paid)
        sent = true
        return [{ id: 'L4', label: 'L4', eligible: true, computeUnitsPerHour: 2.73 }]
      })
    }, auth)
    await page.evaluate(() => window.dispatchEvent(new Event('online')))
    await expect(hint).not.toContainText('Limited to 1')
    await expect(page.locator('.colab-rate')).toContainText('2.73')
  }
  await offline()
  for (const [width, height, zoom] of [[1400, 950, 1], [1000, 700, 1], [1000, 700, 1.5]]) {
    await colabSize(width, height, zoom)
    await limit.evaluate(el => el.scrollIntoView({ block: 'center' }))
    await waitForPropertyScroll()
    await captureRenderer(info, `saved-limit-${width}-${zoom}.png`)
  }
  await reconnect()
  await expect(limit).toHaveValue('2')
  await expect(hint).toContainText('double compute unit usage')
  await offline()
  await limit.selectOption('1')
  await expect(limit).toBeDisabled()
  await expect.poll(() => page.evaluate(() => window.namBot.colab.getSettings())).toMatchObject({ maxSimultaneousJobs: 1 })
  await reconnect()
  await expect(limit).toHaveValue('1')
  await expect(limit).toBeEnabled()
  await limit.selectOption('2')
  await expect.poll(() => page.evaluate(() => window.namBot.colab.getSettings())).toMatchObject({ maxSimultaneousJobs: 2 })
  await page.getByRole('button', { name: 'Sign Out', exact: true }).click()
  await page.getByRole('button', { name: 'Sign in with Google', exact: true }).click()
  await expect(hint).toContainText('previous sign-in')
  await expect(limit).toBeEnabled()
  await page.getByRole('button', { name: 'Enable 2 for this sign-in (experimental)' }).click()
  await expect(hint).not.toContainText('previous sign-in')
  await expect(limit).toHaveValue('2')
})

test('Colab Both individual confirmation and disconnected queue protection', async ({}, info) => {
  await mockColabAccount()
  await colabSize(1400, 950, 1)
  await page.getByText('Set up Colab').click()
  await page.getByRole('button', { name: 'Sign in with Google', exact: true }).click()
  const location = page.getByRole('group', { name: 'Training location', exact: true })
  const bothDefault = location.getByRole('button', { name: 'Both' })
  await expect(bothDefault).toBeEnabled()
  await bothDefault.click()
  await expect(location.locator('[aria-pressed="true"]')).toHaveText('Both')
  await expect.poll(() => page.evaluate(() => window.namBot.colab.getSettings())).toMatchObject({ trainingLocation: 'both' })
  await expect(page.locator('.status-default')).toContainText('Training location: Both')
  await waitForPropertyScroll()
  await captureRenderer(info, 'both-default.png')
  await chooseMenu('File', 'New Job')
  const target = page.getByRole('group', { name: 'Train on', exact: true })
  await expect(target).toHaveCount(0)
  const output = join(dataPath, 'both.wav')
  await writeFile(output, Buffer.alloc(44))
  await page.locator('#job-name').fill('Independent capture')
  await page.locator('#output-audio-path').fill(output)
  await colabSize(1000, 700, 1.5)
  await page.locator('#preset-select').scrollIntoViewIfNeeded()
  await waitForPropertyScroll()
  await captureRenderer(info, 'both-editor-zoom.png')
  await page.locator('.workspace-toolbar').getByRole('button', { name: 'Save Job', exact: true }).click()
  const queue = page.locator('.draft-card').getByRole('button', { name: 'Queue', exact: true })
  const dialog = page.getByRole('alertdialog')
  for (const [gpu, expected] of [['T4', '~4.05 compute units/hour total'], ['L4', '~5.46 compute units/hour total'], ['A100', 'combined rate unknown']]) {
    await app.evaluate(({ BrowserWindow }, second) => {
      const sessions = ['L4', second].map((model, index) => ({
        jobId: `live-${index}`, phase: 'training', runtime: { id: `gpu-${index}`, gpu: model, startedAt: new Date().toISOString() },
        message: '', guidance: null, nextRetryAt: null, attempt: 1, reconnectCount: 0, warmUntil: null, updatedAt: new Date().toISOString()
      }))
      BrowserWindow.getAllWindows()[0].webContents.send('colab:status', { ...sessions[0], sessions })
    }, gpu)
    await expect(page.locator('.colab-session-panel')).toHaveCount(2)
    await expect(page.locator('.colab-session-panel').last()).toContainText(`${gpu} GPU`)
    await queue.click()
    await expect(dialog).toContainText(`In use: L4 + ${gpu}: ${expected}`)
    await expect(dialog).not.toContainText('additional GPU')
    await captureRenderer(info, `both-cost-L4-${gpu}.png`)
    await dialog.getByText('Cancel').click()
  }
  await app.evaluate(({ BrowserWindow }) => {
    const web = BrowserWindow.getAllWindows()[0].webContents
    web.send('colab:status', { phase: 'idle', jobId: null, runtime: null, message: '', guidance: null, nextRetryAt: null,
      attempt: 0, reconnectCount: 0, warmUntil: null, updatedAt: new Date().toISOString() })
    web.send('colab:auth-state', { status: 'signed-in', account: { email: 'studio@example.test', tier: 'unknown', signedInAt: 'current' } })
  })
  await expect(page.locator('.colab-session-panel')).toHaveCount(0)
  await queue.click()
  await expect(dialog).toContainText('Plan unverified')
  await expect(dialog).not.toContainText(/free/i)
  await dialog.getByText('Cancel').click()
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('colab:auth-state', {
    status: 'signed-in', account: { email: 'studio@example.test', tier: 'free', signedInAt: '2026-01-01T00:00:00Z' }
  }))
  await queue.click()
  await expect(dialog).toContainText('Free GPUs may be unavailable or stop without warning')
  await expect(dialog).toContainText('prioritizes people working in Colab notebooks')
  await expect(dialog).toContainText('uploads audio to Google and may use paid compute units')
  expect((await dialog.locator('p').innerText()).length).toBeLessThan(250)
  await captureRenderer(info, 'both-confirm-zoom.png')
  await dialog.getByText('Cancel').click()
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('colab:auth-state', { status: 'signed-out' }))
  await expect(page.locator('.status-default')).toContainText('Training location: Both (Colab disconnected)')
  await queue.click()
  await expect(page.getByRole('alert')).toContainText('Connect to Google Colab')
  await page.locator('.status-default').click()
  const picker = page.getByRole('group', { name: 'Training location' })
  await expect(picker.getByText('Both')).toBeDisabled()
  await expect(picker.getByText('Both')).toHaveAttribute('aria-pressed', 'true')
  await picker.getByText('This computer').click()
  await expect(location).toHaveCount(0)
  await expect(page.locator('.status-default')).toContainText('Training location: This computer')
  expect(await page.evaluate(() => window.namBot.jobs.listQueue())).toEqual([])
  await page.locator('.draft-card').getByText('Edit', { exact: true }).click()
  await expect(target).toHaveCount(0)
  await captureRenderer(info, 'both-editor-disconnected.png')
  expect(errors).toEqual([])
})

test('Colab queue consent leaves paused work untouched on cancel and synchronizes both controls on approval', async ({}, info) => {
  await mockColabAccount()
  await colabSize(1400, 950, 1)
  await page.getByText('Set up Colab').click()
  await page.getByRole('button', { name: 'Sign in with Google', exact: true }).click()
  const before = await page.evaluate(() => window.namBot.jobs.listQueue())
  const settings = page.locator('#training-location')
  const trigger = page.locator('.status-default')
  const dialog = page.getByRole('alertdialog')
  await settings.getByText('Google Colab').click()
  await expect(dialog).toContainText('2 waiting jobs')
  await expect(dialog).toContainText('upload training audio to Google')
  await expect(dialog).toContainText('paid compute units')
  await captureRenderer(info, 'queue-upload-confirm.png')
  await dialog.getByRole('button', { name: 'Cancel' }).click()
  await expect(trigger).toContainText('Training location: This computer')
  expect(await page.evaluate(() => window.namBot.jobs.listQueue())).toEqual(before)
  expect(await page.evaluate(() => window.namBot.colab.getSettings())).toMatchObject({ trainingLocation: 'local' })
  await colabSize(1000, 700, 1.5)
  await trigger.click()
  await page.locator('#status-training-location').getByRole('button', { name: 'Both' }).click()
  await expect(dialog).toContainText('Use Both for 2 waiting jobs?')
  await captureRenderer(info, 'queue-upload-zoom.png')
  await dialog.getByRole('button', { name: 'Change location' }).click()
  await expect(trigger).toContainText('Training location: Both')
  await expect(settings.getByText('Both')).toHaveAttribute('aria-pressed', 'true')
  const after = await page.evaluate(() => window.namBot.jobs.listQueue())
  expect(after).toMatchObject([{ status: 'queued', trainingTarget: 'both' }, { status: 'queued', trainingTarget: 'both' }, before[2]])
  await page.reload()
  await expect(trigger).toContainText('Training location: Both')
  expect(await page.evaluate(() => window.namBot.jobs.listQueue())).toEqual(after)
  expect(errors).toEqual([])
})

test('Colab preparation and training cards stay compact on Jobs and Dashboard', async ({}, info) => {
  const now = new Date(Date.now() - 715_000).toISOString()
  const local: JobRuntimeState = {
    jobId: 'local', jobName: 'Office Heavy 12', status: 'running', pid: null, trainingTarget: 'local',
    frozenJob: { ...defaultJobSpec, id: 'local', createdAt: now, updatedAt: now,
      stopping: { mode: 'convergence', level: 'balanced', maxEpochs: 2000 } },
    frozenPreset: getBuiltInPreset(A2_HEAVY_12_PRESET_ID), currentEpoch: 106, plannedEpochs: 2000, startedAt: now, userMessages: [],
    checkpointSummary: { checkpointCount: 1, bestValidationEsr: 0.0237 },
    deviceSummary: { acceleratorUsed: 'gpu', deviceName: 'NVIDIA GeForce RTX 4070' }
  }
  const remote = page.locator('.queue-card').filter({ hasText: 'Office Heavy 12 (Copy)' })
  for (const view of ['Jobs', 'Dashboard']) {
    await chooseMenu('Navigate', view)
    for (const phase of ['preparing', 'training'] as const) {
      const training = phase === 'training'
      const cloud: JobRuntimeState = {
        ...local, jobId: 'remote', jobName: 'Office Heavy 12 (Copy)', trainingTarget: 'colab', deviceSummary: undefined,
        status: training ? 'running' : 'preparing', currentEpoch: training ? 168 : undefined,
        terminalProgress: training ? { currentEpoch: 168, currentBatch: 60, totalBatches: 66 } : undefined,
        checkpointSummary: training ? { checkpointCount: 1, bestValidationEsr: 0.0204 } : undefined,
        frozenJob: { ...local.frozenJob, id: 'remote', trainingTarget: 'colab' },
        colab: { gpu: 'A100', phase, waitingForGpu: false, nextRetryAt: null, attempt: 1, reconnectCount: 0, restartCount: 0,
          message: training ? 'Training on the Colab A100 GPU.' : 'Installing Neural Amp Modeler on the Colab GPU.',
          guidance: { severity: 'info', code: 'units-unknown', title: 'Compute units are not shown here', body: 'Old rate note' } }
      }
      await app.evaluate(({ BrowserWindow, ipcMain }, runs) => {
        ipcMain.removeHandler('jobs:listQueue')
        ipcMain.handle('jobs:listQueue', () => runs)
        BrowserWindow.getAllWindows()[0].webContents.send('queue:updated', runs)
      }, [cloud, local])
      await expect(remote.locator('.colab-phase')).toHaveText(training ? 'Training' : 'Preparing')
      await expect(remote.locator('.colab-guidance')).toHaveCount(0)
      await expect(remote.locator('.colab-status-message')).toHaveCount(training ? 0 : 1)
      if (!training) await expect(remote).toContainText('Installing Neural Amp Modeler')
      expect((await remote.innerText()).match(/A100/g)).toHaveLength(1)
      await expect(page.locator('.queue-card')).toHaveCount(2)
      for (const [width, height, zoom] of [[1400, 950, 1], [1000, 700, 1], [1000, 700, 1.5]]) {
        await colabSize(width, height, zoom)
        await remote.evaluate(el => el.scrollIntoView({ block: 'nearest' }))
        await captureRenderer(info, `${view}-${phase}-${width}-${zoom}.png`)
        expect(await remote.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
      }
      await colabSize(1400, 950, 1)
      if (training) await checkComputeHelp(info, view)
    }
  }
  expect(errors).toEqual([])
})

test('Colab parallel jobs show separate live GPUs, control targets and paid usage', async ({}, info) => {
  await mockColabAccount()
  await colabSize(1400, 950, 1)
  await page.getByText('Set up Colab').click()
  await page.getByRole('button', { name: 'Sign in with Google', exact: true }).click()
  // Two live sessions can still be on screen after an update from a preview that allowed them.
  const limit = page.locator('#colab-job-limit')
  await expect(page.locator('#colab-gpu')).toBeEnabled()
  if (COLAB_FEATURES.parallelJobs) {
    await expect(limit).toHaveValue('1')
    await expect(page.locator('#colab-limit-hint')).toContainText('double compute unit usage')
  } else await expect(limit).toHaveCount(0)
  await page.locator('#training-location').getByText('Both').click()
  await expect(page.locator('.status-default')).toContainText('Training location: Both')
  if (COLAB_FEATURES.parallelJobs) await limit.selectOption('2')
  await expect.poll(() => page.evaluate(() => window.namBot.colab.getSettings())).toMatchObject({
    trainingLocation: 'both', ...(COLAB_FEATURES.parallelJobs ? { maxSimultaneousJobs: 2 } : {})
  })
  const now = new Date(Date.now() - 600_000).toISOString()
  const runs: JobRuntimeState[] = ['Cabinet', 'Crunch', 'Lead'].map((jobName, index): JobRuntimeState => {
    const trainingTarget = index === 0 ? 'local' : 'colab'
    return {
      jobName, jobId: jobName, status: 'running', pid: null, trainingTarget, currentEpoch: 60 + index * 20,
      frozenJob: { ...defaultJobSpec, id: jobName, trainingTarget, createdAt: now, updatedAt: now },
      frozenPreset: getBuiltInPreset(DEFAULT_PRESET_ID), plannedEpochs: 200, startedAt: now, userMessages: [],
      checkpointSummary: { checkpointCount: 1, bestValidationEsr: 0.012 + index * 0.01 },
      deviceSummary: index ? undefined : { acceleratorUsed: 'gpu', deviceName: 'NVIDIA RTX 4090' },
      colab: index ? { gpu: 'stale', phase: 'training', waitingForGpu: false, message: null, nextRetryAt: null,
        attempt: 1, guidance: null, reconnectCount: 0, restartCount: 0 } : undefined
    }
  })
  const sessions = ['L4', 'T4'].map((gpu, i) => ({
    jobId: runs[i + 1].jobId, phase: 'training', runtime: { id: `mock-${gpu}`, gpu, startedAt: now },
    message: '', guidance: null, nextRetryAt: null, attempt: 1, reconnectCount: 0, warmUntil: null, updatedAt: now
  }))
  await app.evaluate(({ BrowserWindow, ipcMain }, data) => {
    ipcMain.removeHandler('jobs:listQueue')
    ipcMain.handle('jobs:listQueue', () => data.runs)
    const web = BrowserWindow.getAllWindows()[0].webContents
    web.send('queue:updated', data.runs)
    web.send('colab:status', { ...data.sessions[0], sessions: data.sessions })
  }, { runs, sessions })
  await expect(page.locator('.colab-rate')).toContainText('L4 + T4: ~4.05 compute units/hour total')
  const sizes = [[1400, 950, 1], [1000, 700, 1], [1000, 700, 1.5]]
  for (const view of ['Settings', 'Jobs', 'Dashboard']) {
    if (view !== 'Settings') await chooseMenu('Navigate', view)
    const cards = page.locator('.queue-card')
    if (view !== 'Settings') {
      await expect(cards).toHaveCount(3)
      for (const session of sessions) {
        const card = cards.filter({ hasText: session.jobId })
        await expect(card).toContainText(`Google Colab ${session.runtime.gpu}`)
        await expect(card).not.toContainText('stale')
        await expect(card.getByRole('button', { name: /Stop/ }).first()).toBeEnabled()
      }
      await expect(page.locator('.colab-session-panel')).toHaveCount(0)
    }
    for (const [width, height, zoom] of sizes) {
      await colabSize(width, height, zoom)
      await expect(page.locator('.status-location')).toHaveText(['Local · NVIDIA RTX 4090', 'Colab L4', 'Colab T4'])
      if (view === 'Settings') {
        await page.locator('#colab-gpu').evaluate(el => el.scrollIntoView({ block: 'center' }))
        await waitForPropertyScroll()
      } else {
        await cards.first().evaluate(el => el.scrollIntoView({ block: 'center' }))
        expect(await cards.evaluateAll(elements => elements.every(el => el.scrollWidth <= el.clientWidth + 1))).toBe(true)
      }
      await captureRenderer(info, `${view}-parallel-${width}-${zoom}.png`)
      if (view !== 'Settings' && width === 1000) {
        if (zoom > 1) {
          await cards.nth(1).evaluate(el => el.scrollIntoView({ block: 'center' }))
          await captureRenderer(info, `${view}-parallel-middle-${width}-${zoom}.png`)
        }
        await cards.last().evaluate(el => el.scrollIntoView({ block: 'end' }))
        await captureRenderer(info, `${view}-parallel-last-${width}-${zoom}.png`)
      }
    }
    await colabSize(1400, 950, 1)
    if (view === 'Settings' && COLAB_FEATURES.parallelJobs) {
      await limit.selectOption('1')
      await expect.poll(() => page.evaluate(() => window.namBot.colab.getSettings())).toMatchObject({ maxSimultaneousJobs: 1 })
      await expect(page.locator('.status-run')).toHaveCount(3)
    }
  }
  await app.evaluate(({ BrowserWindow, ipcMain }, data) => {
    const web = BrowserWindow.getAllWindows()[0].webContents
    const active = data.sessions[0]
    const idle = { ...data.sessions[1], jobId: null, phase: 'keeping-warm' }
    web.send('queue:updated', data.runs.slice(0, 2))
    web.send('colab:status', { ...active, sessions: [active, idle] })
    ipcMain.removeHandler('colab:releaseRuntime')
    ipcMain.handle('colab:releaseRuntime', (_event, id) => {
      if (id !== idle.runtime.id) throw new Error('Wrong GPU selected')
      web.send('colab:status', active)
    })
    ipcMain.removeHandler('colab:getStatus')
    ipcMain.handle('colab:getStatus', () => active)
  }, { runs, sessions })
  await expect(page.locator('.colab-session-panel')).toContainText('T4 GPU')
  await page.getByRole('button', { name: 'Release Now' }).click()
  await expect(page.locator('.colab-session-panel')).toHaveCount(0)
  await expect(page.locator('.status-location')).toHaveText(['Local · NVIDIA RTX 4090', 'Colab L4'])
  expect(errors).toEqual([])
})

test('Colab actual locations on concurrent runs and local fallback', async ({}, info) => {
  await mockColabAccount()
  await page.getByText('Set up Colab').click()
  await page.getByRole('button', { name: 'Sign in with Google', exact: true }).click()
  await expect(page.locator('#colab-gpu')).toBeVisible()
  const now = new Date().toISOString()
  const local: JobRuntimeState = {
    jobId: 'local', jobName: 'Local capture', status: 'running', pid: null, trainingTarget: 'local',
    frozenJob: { ...defaultJobSpec, id: 'local', createdAt: now, updatedAt: now },
    frozenPreset: getBuiltInPreset(DEFAULT_PRESET_ID), currentEpoch: 60, plannedEpochs: 200, startedAt: now, userMessages: [],
    deviceSummary: { acceleratorUsed: 'gpu', deviceName: 'NVIDIA RTX 4090' }
  }
  const remote: JobRuntimeState = {
    ...local, jobId: 'remote', jobName: 'Cloud capture', trainingTarget: 'colab', deviceSummary: undefined,
    frozenJob: { ...local.frozenJob, id: 'remote', trainingTarget: 'colab' },
    colab: { gpu: 'T4', phase: 'training', waitingForGpu: false, message: null, nextRetryAt: null, attempt: 1, guidance: null, reconnectCount: 0, restartCount: 0 }
  }
  const show = async (runs: JobRuntimeState[]): Promise<void> => {
    await app.evaluate(({ BrowserWindow, ipcMain }, current) => {
      ipcMain.removeHandler('jobs:listQueue')
      ipcMain.handle('jobs:listQueue', () => current)
      const web = BrowserWindow.getAllWindows()[0].webContents
      web.send('queue:updated', current)
      const active = current.length === 2
      web.send('colab:status', { phase: active ? 'training' : 'idle', jobId: active ? 'remote' : null,
        runtime: active ? { id: 'mock', gpu: 'L4', startedAt: new Date().toISOString() } : null,
        message: '', guidance: null, nextRetryAt: null, attempt: 1, reconnectCount: 0, warmUntil: null, updatedAt: new Date().toISOString() })
    }, runs)
  }
  await page.locator('#training-location').getByText('Google Colab').click()
  await expect(page.locator('.status-default')).toContainText('Training location: Google Colab')
  await show([local, remote])
  for (const view of ['Dashboard', 'Diagnostics', 'Jobs']) {
    await chooseMenu('Navigate', view)
    if (view !== 'Jobs') await expect(page.locator('.diagnostic-summary-card').filter({ hasText: 'Google Colab' })).toContainText('Colab Pro · L4')
    if (view !== 'Diagnostics') await expect(page.locator('.queue-card').filter({ hasText: 'Cloud capture' })).toContainText('Google Colab L4')
    for (const [width, height, zoom] of [[1400, 950, 1], [1000, 700, 1], [1000, 700, 1.5]]) {
      await colabSize(width, height, zoom)
      await expect(page.locator('.status-location')).toHaveText(['Local · NVIDIA RTX 4090', 'Colab L4'])
      await expect(page.locator('.status-activity')).toHaveText('Training')
      await captureRenderer(info, `${view}-${width}-${zoom}.png`)
    }
    await colabSize(1400, 950, 1)
  }
  if (!remote.colab) throw new Error('Missing simulated Colab state')
  await show([{ ...remote, trainingTarget: 'local', deviceSummary: local.deviceSummary,
    colab: { ...remote.colab, fallback: { at: now, reason: 'No GPU available.' } } }])
  await expect(page.locator('.status-location')).toHaveText('Local · NVIDIA RTX 4090 · (fallback)')
  await expect(page.locator('.queue-card')).not.toContainText('T4')
  await captureRenderer(info, 'local-fallback.png')
  await chooseMenu(await settingsMenu(), 'Settings')
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('colab:auth-state', { status: 'signed-out' }))
  const saved = page.locator('#training-location').getByText('Google Colab')
  await expect(saved).toBeDisabled()
  await expect(saved).toHaveAttribute('aria-pressed', 'true')
  await expect(saved).toContainText('✓')
  await expect(page.locator('.status-default')).toContainText('Training location: Google Colab (Colab disconnected)')
  await captureLocationSizes(info, 'Training location', 'saved-disconnected')
  expect(errors).toEqual([])
})

test('settings property sections retain auto-save, browsing, validation, and defaults', async ({}, info) => {
  // Windows CI uses a compact display; Author and Application share the final
  // scroll position, which must not override the section the user selected.
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1024, 768))
  await chooseMenu(await settingsMenu(), 'Settings')
  const toolbar = page.locator('.workspace-toolbar')
  const sections = page.getByRole('navigation', { name: 'Settings sections' })
  await expect(toolbar.getByRole('heading', { name: 'Settings', exact: true })).toHaveCount(1)
  // Signed out, the Google Colab section offers the sign-in and nothing that needs an account.
  await expect(sections.getByRole('button', { name: 'Google Colab', exact: true })).toBeVisible()
  await expect(page.locator('section[aria-labelledby="settings-colab-heading"]').getByRole('button', { name: 'Sign in with Google', exact: true })).toBeEnabled()
  await expect(page.locator('#colab-keep-warm')).toHaveCount(0)
  await page.locator('#settings-backend-mode').selectOption('conda-prefix')
  await page.locator('#settings-environment-prefix').fill(join(dataPath, 'environment'))
  await page.locator('#settings-backend-mode').selectOption('conda-name')
  await page.locator('#settings-environment-name').fill('property-smoke')
  await page.getByRole('button', { name: 'Validate Backend', exact: true }).click()
  await captureRenderer(info, 'settings-backend.png')
  await sections.getByRole('button', { name: 'Folders', exact: true }).click()
  await waitForPropertyScroll()
  await app.evaluate(({ dialog }, path) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [path] })
  }, dataPath)
  await page.getByRole('region', { name: 'Folders', exact: true }).getByRole('button', { name: 'Browse', exact: true }).first().click()
  await expect(page.locator('#settings-output-root')).toHaveValue(dataPath)
  await sections.getByRole('button', { name: 'Author', exact: true }).click()
  await waitForPropertyScroll()
  await expect(sections.getByRole('button', { name: 'Author', exact: true })).toHaveAttribute('aria-current', 'location')
  await page.locator('#settings-author-name').fill('Property sheet author')
  await page.locator('#settings-author-url').fill('https://example.com/studio')
  await page.getByLabel('Automatically open results folder after training').check()
  await expect(toolbar.getByRole('status')).toHaveText('Saved')
  await captureRenderer(info, 'settings-defaults.png')
  await chooseMenu('Navigate', 'Jobs')
  await expect(page.locator('.app-title-bar-section')).toHaveText('Jobs')
  await chooseMenu(await settingsMenu(), 'Settings')
  await expect(page.locator('#settings-environment-name')).toHaveValue('property-smoke')
  await expect(page.locator('#settings-output-root')).toHaveValue(dataPath)
  await expect(page.locator('#settings-author-name')).toHaveValue('Property sheet author')
  await expect(page.getByLabel('Automatically open results folder after training')).toBeChecked()
  await app.evaluate(({ BrowserWindow }) => { const window = BrowserWindow.getAllWindows()[0]; window.setSize(1000, 700); window.webContents.setZoomFactor(1.5) })
  await sections.getByRole('button', { name: 'Folders', exact: true }).click()
  await waitForPropertyScroll()
  await expect.poll(() => page.locator('.property-workspace').evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true)
  await expect(toolbar.getByRole('status')).toBeInViewport()
  await captureRenderer(info, 'settings-folders-small.png')
  expect(errors).toEqual([])
})

test('notification setting respects platform availability and fits narrow and zoomed layouts', async ({}, info) => {
  await chooseMenu(await settingsMenu(), 'Settings')
  const sections = page.getByRole('navigation', { name: 'Settings sections' })
  await sections.getByRole('button', { name: 'Application', exact: true }).click()
  await waitForPropertyScroll()
  const enabled = page.getByLabel('Enable desktop notifications', { exact: true })
  if (process.platform === 'darwin') {
    await expect(enabled).toBeDisabled()
    await expect(enabled).not.toBeChecked()
    await expect(enabled).toHaveAccessibleDescription(/unavailable in unsigned macOS applications/)
    await expect(page.locator('#settings-notifications-unavailable')).toBeVisible()
  } else {
    await expect(enabled).toBeEnabled()
    await expect(enabled).toBeChecked()
    await enabled.uncheck()
    await expect(page.locator('.workspace-toolbar').getByRole('status')).toHaveText('Saved')
    await expect.poll(async () => JSON.parse(await readFile(join(dataPath, 'settings.json'), 'utf8')).notificationsEnabled).toBe(false)
    await chooseMenu('Navigate', 'Dashboard')
    await expect(page.locator('.app-title-bar-section')).toHaveText('Dashboard')
    await chooseMenu(await settingsMenu(), 'Settings')
    await expect(page.locator('.app-title-bar-section')).toHaveText('Settings')
    await sections.getByRole('button', { name: 'Application', exact: true }).click()
    await expect(enabled).not.toBeChecked()
    await enabled.check()
    await expect(page.locator('.workspace-toolbar').getByRole('status')).toHaveText('Saved')
    await expect.poll(async () => JSON.parse(await readFile(join(dataPath, 'settings.json'), 'utf8')).notificationsEnabled).toBe(true)
    await enabled.focus()
  }
  await captureRenderer(info, 'notifications-normal.png')
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1000, 700))
  await sections.getByRole('button', { name: 'Application', exact: true }).click()
  await captureRenderer(info, 'notifications-narrow.png')
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(1.5))
  await sections.getByRole('button', { name: 'Application', exact: true }).click()
  await page.locator('.property-row').filter({ has: enabled }).scrollIntoViewIfNeeded()
  await enabled.hover()
  await expect.poll(() => page.locator('.property-workspace').evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true)
  await captureRenderer(info, 'notifications-zoomed.png')
  expect(errors).toEqual([])
})

test('property navigation retains the chosen section within one pixel of the scroll limit', async () => {
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(1024, 768))
  await chooseMenu(await settingsMenu(), 'Settings')
  const editor = page.locator('.property-workspace')
  const sections = page.getByRole('navigation', { name: 'Settings sections' })
  const motionPreferences: Array<'reduce' | 'no-preference'> = ['reduce', 'no-preference']
  for (const reducedMotion of motionPreferences) {
    await page.emulateMedia({ reducedMotion })
    await sections.getByRole('button', { name: 'Application', exact: true }).click()
    await waitForPropertyScroll()
    await editor.evaluate(element => { element.scrollTop = element.scrollHeight - element.clientHeight - 1 })
    await waitForPropertyScroll()
    await sections.getByRole('button', { name: 'Author', exact: true }).click()
    await waitForPropertyScroll()
    await expect(sections.getByRole('button', { name: 'Author', exact: true })).toHaveAttribute('aria-current', 'location')
    await page.locator('#settings-author-heading').press(process.platform === 'darwin' ? 'Meta+ArrowUp' : 'Control+Home')
    await waitForPropertyScroll()
    await expect(sections.getByRole('button', { name: 'Backend', exact: true })).toHaveAttribute('aria-current', 'location')
  }
  expect(errors).toEqual([])
})

test('batch filename previews follow each audio file and ignore the shared batch label', async () => {
  await chooseMenu('Navigate', 'Jobs')
  const first = join(dataPath, 'Clean.wav')
  const second = join(dataPath, 'Drive.wav')
  await writeFile(first, Buffer.alloc(44))
  await writeFile(second, Buffer.alloc(44))
  const chooser = page.waitForEvent('filechooser')
  await page.locator('.workspace-toolbar').getByRole('button', { name: 'Add audio files', exact: true }).click()
  await (await chooser).setFiles([first, second])
  await page.getByLabel('Batch Label', { exact: false }).fill('Studio session')
  await expect(page.locator('.model-filename-output > span')).toHaveText(['Clean.nam', 'Drive.nam'])
  await page.getByLabel('Append final ESR', { exact: true }).check()
  await expect(page.locator('.model-filename-output > span')).toHaveText(['Clean - ESR [pending].nam', 'Drive - ESR [pending].nam'])
  await page.locator('.workspace-toolbar').getByRole('button', { name: 'Create Batch', exact: true }).click()
  await expect(page.locator('.draft-card h4')).toHaveCount(2)
  expect((await page.locator('.draft-card h4').allTextContents()).sort()).toEqual(['Clean', 'Drive'])
  expect(errors).toEqual([])
})

test('Presets filters, fixed editor actions and file round-trip remain functional', async ({}, info) => {
  await chooseMenu('Navigate', 'Presets')
  const toolbar = page.locator('.workspace-toolbar')
  const rows = page.locator('.preset-library-row')
  await expect(rows).toHaveCount(7)
  await page.getByRole('group', { name: 'Preset architecture' }).getByRole('button', { name: 'A2', exact: true }).click()
  await expect(rows).toHaveCount(3)
  await page.getByRole('searchbox', { name: 'Search presets' }).fill('Heavy')
  // The Ultra description also includes Heavy; search covers descriptions as well as names.
  await expect(rows).toHaveCount(2)
  await page.getByRole('searchbox', { name: 'Search presets' }).fill('Heavy 12')
  await expect(rows).toHaveCount(1)
  await rows.first().focus()
  await page.keyboard.press('Space')
  await expect(rows.first()).toHaveAttribute('aria-expanded', 'true')
  await expect(rows.first().getByRole('button', { name: 'Copy Preset JSON' })).toBeVisible()
  await rows.first().getByRole('button', { name: 'Customize', exact: true }).click()
  await page.locator('#preset-name').fill('Workspace preset')
  await captureRenderer(info, 'preset-editor.png')
  await page.locator('.preset-editor-workspace').evaluate(element => { element.scrollTop = element.scrollHeight })
  await expect(toolbar).toBeInViewport()
  await toolbar.getByRole('button', { name: 'Save Preset', exact: true }).click()
  await expect(rows).toHaveCount(8)
  const saved = rows.filter({ has: page.getByRole('heading', { name: 'Workspace preset', exact: true }) })
  const exportPath = join(dataPath, 'workspace-preset.json')
  await app.evaluate(({ dialog }, filePath) => {
    dialog.showSaveDialog = async () => ({ canceled: false, filePath })
  }, exportPath)
  await saved.getByRole('button', { name: 'Export', exact: true }).click()
  await expect.poll(async () => {
    try { return JSON.parse(await readFile(exportPath, 'utf8')).name } catch { return null }
  }).toBe('Workspace preset')
  await app.evaluate(({ dialog }, filePath) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [filePath] })
  }, exportPath)
  await toolbar.getByRole('button', { name: 'Import Preset', exact: true }).click()
  await expect(rows).toHaveCount(9)
  await expect(saved).toHaveCount(2)
  await page.getByRole('searchbox', { name: 'Search presets' }).fill('no-matching-preset')
  await expect(page.getByText('No matching presets.', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Clear filters' }).click()
  await expect(rows).toHaveCount(9)
  await page.screenshot({ path: info.outputPath('presets-library.png') })
  expect(errors).toEqual([])
})

test('menu navigation protects unsaved job, batch and preset editors', async () => {
  await chooseMenu('File', 'New Job')
  await page.locator('#job-name').fill('Uncommitted shell test')
  await chooseMenu(await settingsMenu(), 'Settings')
  await expect(page.getByRole('alertdialog')).toBeVisible()
  await page.getByRole('button', { name: 'Keep Editing', exact: true }).click()
  await expect(page.locator('#job-name')).toHaveValue('Uncommitted shell test')
  await chooseMenu('File', 'New Preset')
  await page.getByRole('button', { name: 'Discard and Leave', exact: true }).click()
  await page.locator('#preset-name').fill('Unsaved preset')
  await chooseMenu('Navigate', 'Jobs')
  await expect(page.getByRole('alertdialog')).toBeVisible()
  await page.getByRole('button', { name: 'Keep Editing', exact: true }).click()
  await expect(page.locator('#preset-name')).toHaveValue('Unsaved preset')
  await chooseMenu('Navigate', 'Jobs')
  await page.getByRole('button', { name: 'Discard and Leave', exact: true }).click()
  const wav = join(dataPath, 'batch-output.wav')
  const secondWav = join(dataPath, 'batch-output-2.wav')
  await writeFile(wav, Buffer.alloc(44))
  await writeFile(secondWav, Buffer.alloc(44))
  const picker = page.waitForEvent('filechooser')
  await page.getByRole('button', { name: 'CLICK TO BROWSE FILES' }).click()
  await (await picker).setFiles([wav, secondWav])
  await expect(page.getByLabel('Batch Label', { exact: false })).toBeVisible()
  await chooseMenu('Navigate', 'Dashboard')
  await expect(page.getByRole('alertdialog')).toBeVisible()
  await page.getByRole('button', { name: 'Keep Editing', exact: true }).click()
  await expect(page.getByLabel('Batch Label', { exact: false })).toBeVisible()
  expect(errors).toEqual([])
})

test('window close and quit can be canceled during simulated training', async () => {
  await app.evaluate(() => {
    process.env.NAM_BOT_DESKTOP_SHELL_ACTIVE = '1'
  })
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close())
  await expect(page.getByRole('dialog', { name: 'Training is still running' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Keep Training', exact: true })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await app.evaluate(({ app }) => app.quit())
  await page.getByRole('button', { name: 'Keep Training', exact: true }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await chooseMenu(process.platform === 'darwin' ? await app.evaluate(({ app }) => app.name) : 'File', 'quit')
  await page.getByRole('button', { name: 'Keep Training', exact: true }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close())
  await expect(page.getByRole('dialog')).toBeVisible()
  await page.reload()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close())
  await page.getByRole('button', { name: 'Keep Training', exact: true }).click()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.locator('.app-title-bar')).toBeVisible()
})

test('blank new jobs cancel quietly after default audio loads; actual and reverted edits are distinguished', async () => {
  await chooseMenu('Navigate', 'Jobs')
  const toolbar = page.locator('.workspace-toolbar')
  await toolbar.getByRole('button', { name: 'New Job', exact: true }).click()
  await expect(page.locator('#input-audio-path')).not.toHaveValue('')
  await toolbar.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(page.locator('#job-name')).toHaveCount(0)
  await expect(page.getByRole('alertdialog')).toHaveCount(0)
  await toolbar.getByRole('button', { name: 'New Job', exact: true }).click()
  const original = await page.locator('#job-name').inputValue()
  await page.locator('#job-name').fill('Actual entry')
  await toolbar.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(page.getByRole('alertdialog')).toBeVisible()
  await page.getByRole('button', { name: 'Keep Editing', exact: true }).click()
  await page.locator('#job-name').fill(original)
  await toolbar.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(page.locator('#job-name')).toHaveCount(0)
  await toolbar.getByRole('button', { name: 'New Job', exact: true }).click()
  await expect(page.locator('#input-audio-path')).not.toHaveValue('')
  await chooseMenu(await settingsMenu(), 'Settings')
  await expect(page.locator('.app-title-bar-section')).toHaveText('Settings')
  await expect(page.getByRole('alertdialog')).toHaveCount(0)
  await expect(toolbar.getByRole('status')).toHaveText('Saved')
  await expect(toolbar.getByRole('button', { name: 'Save Settings', exact: true })).toHaveCount(0)
  expect(errors).toEqual([])
})

test('lifetime dashboard dismisses recent runs without deleting Jobs or lifetime records', async ({}, info) => {
  const panel = page.getByRole('region', { name: 'Lifetime training statistics' })
  const table = panel.getByRole('table', { name: 'Recent completed runs' })
  await expect(table.locator('tbody tr')).toHaveCount(5)
  await expect(table.locator('.recent-training-name')).toHaveText(['Capture 7', 'Capture 6', 'Capture 5', 'Capture 4', 'Capture 3'])
  await expect(panel.getByRole('button', { name: 'Save Report', exact: true })).toHaveCount(0)
  await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0].setSize(1400, 950) })
  const hide = panel.getByRole('button', { name: 'Hide Capture 7 from Dashboard', exact: true })
  await hide.focus()
  await expect(hide).toBeFocused()
  await captureRenderer(info, 'recent-runs-compact.png')
  expect(await table.locator('tbody tr').first().evaluate(element => element.getBoundingClientRect().height)).toBeLessThanOrEqual(42)
  await page.keyboard.press('Enter')
  await expect(table.locator('.recent-training-name')).toHaveText(['Capture 6', 'Capture 5', 'Capture 4', 'Capture 3', 'Capture 1'])
  await chooseMenu('Navigate', 'Jobs')
  await expect(page.getByRole('heading', { name: 'Capture 7', exact: true })).toBeVisible()
  await chooseMenu('Navigate', 'Dashboard')
  await expect(table).toBeVisible()
  await page.reload()
  await expect(table.locator('.recent-training-name')).toHaveText(['Capture 6', 'Capture 5', 'Capture 4', 'Capture 3', 'Capture 1'])
  await app.evaluate(({ BrowserWindow }) => { const window = BrowserWindow.getAllWindows()[0]; window.setSize(1000, 700); window.webContents.setZoomFactor(1.5) })
  await table.scrollIntoViewIfNeeded()
  await assertSafeArea()
  await expect.poll(() => panel.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true)
  await captureRenderer(info, 'recent-runs-zoomed.png')
  await panel.getByRole('button', { name: 'Clear all', exact: true }).click()
  await expect(panel.getByText('No recent runs to show.')).toBeVisible()
  await expect(panel.getByRole('button', { name: 'Clear all', exact: true })).toBeDisabled()
  await page.reload()
  await expect(panel.getByText('No recent runs to show.')).toBeVisible()
  await expect(panel.locator('.training-totals > div').first().locator('dd')).toHaveText('7')
  expect(await page.evaluate(async () => (await window.namBot.jobs.listQueue()).length)).toBe(8)
  const saved = JSON.parse(await readFile(join(dataPath, 'training-statistics.json'), 'utf8'))
  expect(saved.runs).toHaveLength(8)
  expect(saved.dismissedRecentRunIds).toHaveLength(7)
  expect(errors).toEqual([])
})

test('lifetime dashboard retains statistics after clearing job history', async ({}, info) => {
  const panel = page.getByRole('region', { name: 'Lifetime training statistics' })
  await expect(panel.locator('.training-totals > div').nth(0).locator('dd')).toHaveText('2')
  await expect(panel.locator('.training-totals > div').nth(1).locator('dd')).toHaveText('1.5 h')
  await expect(panel.locator('.training-totals > div').nth(2).locator('dd')).toHaveText('40')
  await expect(panel.locator('.training-favorite')).toHaveText('Studio capture')
  const recentRuns = panel.getByRole('table', { name: 'Recent completed runs' })
  await expect(recentRuns.locator('tbody tr')).toHaveCount(2)
  await expect(recentRuns.locator('.recent-training-name')).toHaveText(['Capture 1', 'Capture 0'])
  await expect(recentRuns.locator('tbody tr').first()).toContainText('Studio capture')
  await expect(recentRuns.locator('tbody tr').first()).toContainText('30m 0s')
  await captureRenderer(info, 'dashboard-statistics.png')
  await page.evaluate(async () => { await window.namBot.jobs.clearFinished() })
  await page.reload()
  await expect(panel.locator('.training-totals > div').nth(0).locator('dd')).toHaveText('2')
  await expect(recentRuns.locator('.recent-training-name')).toHaveText(['Capture 1', 'Capture 0'])
  expect(await page.evaluate(() => window.namBot.jobs.listQueue())).toEqual([])
  const saved = JSON.parse(await readFile(join(dataPath, 'training-statistics.json'), 'utf-8'))
  expect(saved.runs).toHaveLength(3)
  expect(saved.runs[0].modelName).toBe('Capture 0')
  await expect(page.getByRole('button', { name: 'Configure backend', exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Run diagnostics', exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Open jobs', exact: true })).toHaveCount(0)
  await app.evaluate(({ BrowserWindow }) => { const window = BrowserWindow.getAllWindows()[0]; window.setSize(1000, 700); window.webContents.setZoomFactor(1.5) })
  await assertSafeArea()
  await expect.poll(() => panel.evaluate(element => element.getBoundingClientRect().right <= window.innerWidth)).toBe(true)
  await expect.poll(() => panel.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true)
  await recentRuns.scrollIntoViewIfNeeded()
  await captureRenderer(info, 'dashboard-statistics-small.png')
  expect(errors).toEqual([])
})

test('About uses a themed modal with keyboard focus, dismissal, and guarded credits navigation', async ({}, info) => {
  const trigger = process.platform === 'win32' ? page.locator('.app-title-bar-menu') : page.locator('.workspace-toolbar').getByRole('button', { name: 'New job', exact: true })
  await trigger.focus()
  await chooseMenu(await aboutMenu(), 'About NAM-BOT')
  const modal = page.getByRole('dialog', { name: 'About NAM-BOT' })
  await expect(modal).toBeVisible()
  await expect(modal.getByRole('button', { name: 'Close', exact: true })).toBeFocused()
  await expect(modal.locator('button').nth(process.platform === 'darwin' ? 2 : 0)).toHaveText('Close')
  await page.keyboard.press('Shift+Tab')
  await expect(modal.getByRole('button', { name: 'Project Website', exact: true })).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(modal.getByRole('button', { name: 'Close', exact: true })).toBeFocused()
  await page.screenshot({ path: info.outputPath('themed-about.png') })
  await page.keyboard.press('Escape')
  await expect(modal).toHaveCount(0)
  await expect(trigger).toBeFocused()
  await chooseMenu('File', 'New Job')
  await page.locator('#job-name').fill('Protected entry')
  await chooseMenu(await aboutMenu(), 'About NAM-BOT')
  await modal.getByRole('button', { name: 'Credits Screen', exact: true }).click()
  await expect(modal).toHaveCount(0)
  await expect(page.getByRole('alertdialog')).toBeVisible()
  await page.getByRole('button', { name: 'Keep Editing', exact: true }).click()
  await expect(page.locator('#job-name')).toHaveValue('Protected entry')
  expect(errors).toEqual([])
})

test('a second instance activates the existing window', async () => {
  const window = await app.browserWindow(page)
  await window.evaluate((win) => win.minimize())
  const executable = await app.evaluate(() => process.execPath)
  const args = process.env.NAM_BOT_TEST_EXECUTABLE ? [] : ['.']
  const environment: NodeJS.ProcessEnv = { ...process.env, NAM_BOT_DESKTOP_SHELL_SMOKE: '1', NAM_BOT_DESKTOP_SHELL_DATA: dataPath }
  delete environment.ELECTRON_RUN_AS_NODE
  const child = spawn(executable, args, { env: environment, windowsHide: true, stdio: 'ignore' })
  const result = await new Promise<number | null>((resolve, reject) => {
    const timer = setTimeout(() => { child.kill(); reject(new Error('Second instance did not exit')) }, 15_000)
    child.once('error', (error) => { clearTimeout(timer); reject(error) })
    child.once('exit', (code) => { clearTimeout(timer); resolve(code) })
  })
  expect(result).toBe(0)
  await expect.poll(() => window.evaluate((win) => win.isMinimized())).toBe(false)
  expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1)
})

test('macOS recreates the window with functioning shell subscriptions', async () => {
  test.skip(process.platform !== 'darwin', 'macOS Dock lifecycle only')
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close())
  await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(0)
  const newWindow = app.waitForEvent('window')
  await app.evaluate(({ app }) => app.emit('activate'))
  page = await newWindow
  page.on('pageerror', (error) => errors.push(error.message))
  await expect(page.locator('.app-title-bar')).toBeVisible()
  await assertSafeArea()
  expect(errors).toEqual([])
})

test('application menu commands reopen a closed window and retain saved editor defaults', async () => {
  if (process.platform !== 'darwin') {
    // Exercise the Mac lifetime locally too, without spoofing platform APIs.
    // This changes only this isolated test process, not production behavior.
    await app.evaluate(({ app }) => { app.removeAllListeners('window-all-closed') })
  }
  await chooseMenu(await settingsMenu(), 'Settings')
  await page.locator('#settings-author-name').fill('Mac author')
  await expect(page.locator('.workspace-toolbar').getByRole('status')).toHaveText('Saved')
  const cases = [
    { menu: 'File', item: 'New Job', section: 'Jobs' },
    { menu: 'File', item: 'New Preset', section: 'Presets' },
    { menu: await settingsMenu(), item: 'Settings', section: 'Settings' }
  ]
  for (const selection of cases) {
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close())
    await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(0)
    const opened = app.waitForEvent('window')
    await chooseMenu(selection.menu, selection.item)
    page = await opened
    page.on('pageerror', (error) => errors.push(error.message))
    await expect(page.locator('.app-title-bar-section')).toHaveText(selection.section)
    await assertSafeArea()
    if (selection.item === 'New Job') {
      await expect(page.getByLabel('Modeled By', { exact: true })).toHaveValue('Mac author')
    } else if (selection.item === 'New Preset') {
      await expect(page.locator('.workspace-toolbar').getByRole('button', { name: 'Save Preset', exact: true })).toBeVisible()
    } else {
      await expect(page.locator('#settings-author-name')).toHaveValue('Mac author')
      await expect(page.locator('#settings-output-root')).toHaveAttribute('placeholder', process.platform === 'win32' ? 'C:\\Users\\...\\NAM\\outputs' : '/path/to/NAM/outputs')
    }
  }
  expect(errors).toEqual([])
})

test('shell requests reject foreign windows and report native focus changes', async () => {
  const main = await app.browserWindow(page)
  const newWindow = app.waitForEvent('window')
  await app.evaluate(({ BrowserWindow, app }) => {
    const foreign = new BrowserWindow({ width: 300, height: 200, webPreferences: {
      preload: `${app.getAppPath()}/out/preload/index.js`, sandbox: true, contextIsolation: true, nodeIntegration: false
    } })
    void foreign.loadURL('about:blank')
    foreign.focus()
  })
  const foreign = await newWindow
  await foreign.waitForLoadState()
  await expect(page.locator('.app-title-bar')).toHaveAttribute('data-focused', 'false')
  expect(await foreign.evaluate(async () => {
    try { await window.namBot.shell.getWindowState(); return 'accepted' } catch (error) { return String(error) }
  })).toContain('main application window')
  expect(await foreign.evaluate(async () => {
    try { await window.namBot.shell.setDialogsReady(true); return 'accepted' } catch (error) { return String(error) }
  })).toContain('main application window')
  expect(await foreign.evaluate(async () => {
    try { await window.namBot.shell.respondToDialog('unknown', 1); return 'accepted' } catch (error) { return String(error) }
  })).toContain('main application window')
  const foreignWindow = await app.browserWindow(foreign)
  await foreignWindow.evaluate((win) => win.close())
  await main.evaluate((win) => win.focus())
  await expect(page.locator('.app-title-bar')).toHaveAttribute('data-focused', 'true')
})

test('Windows caption controls stay above the workspace toolbar', async ({}, info) => {
  test.skip(process.platform !== 'win32', 'Windows nonclient hit testing only')
  for (const maximized of [false, true]) {
    if (maximized) await transitionNativeWindow('maximize')
    for (const zoom of [0.75, 1, 1.25, 1.5]) {
      await app.evaluate(({ BrowserWindow }, factor) => BrowserWindow.getAllWindows()[0].webContents.setZoomFactor(factor), zoom)
      await assertSafeArea()
      const geometry = await page.evaluate(() => {
        const header = document.querySelector('.app-title-bar')!
        const bar = header.getBoundingClientRect()
        const safe = document.querySelector('.app-title-bar-safe-area')!.getBoundingClientRect()
        const toolbar = document.querySelector('.workspace-toolbar')!.getBoundingClientRect()
        const probe = document.createElement('div')
        probe.style.cssText = 'position:fixed;top:env(titlebar-area-y,0px);height:env(titlebar-area-height,0px)'
        document.body.append(probe)
        const overlay = probe.getBoundingClientRect()
        probe.remove()
        return {
          bar: bar.toJSON(), overlay: overlay.toJSON(), toolbar: toolbar.toJSON(),
          dividerTop: bar.bottom - Number.parseFloat(getComputedStyle(header).borderBottomWidth),
          nativeBottom: overlay.bottom,
          points: [1, 3, 5].map((column) => ({
            name: 'toolbar-below-control-' + column,
            x: safe.right + (window.innerWidth - safe.right) * column / 6,
            y: toolbar.top
          }))
        }
      })
      await writeFile(info.outputPath('caption-edge-' + maximized + '-' + zoom + '.json'), JSON.stringify(geometry, null, 2))
      expect(geometry.dividerTop, 'Divider must remain below the native painted area').toBeGreaterThanOrEqual(geometry.nativeBottom - 0.02)
      // Forced Chromium DPI does not change Windows DPI. In those runs, inspect
      // overlay geometry only; DIP-to-screen conversion cannot locate OS hits.
      if (process.env.NAM_BOT_TEST_SCALE) continue
      const native = await app.evaluate(({ BrowserWindow, screen }, points) => {
        const win = BrowserWindow.getAllWindows()[0]
        const bounds = win.getContentBounds()
        const factor = win.webContents.getZoomFactor()
        return {
          handle: win.getNativeWindowHandle().readBigUInt64LE().toString(),
          points: points.map((point) => ({ name: point.name, ...screen.dipToScreenPoint({
            x: Math.round(bounds.x + point.x * factor), y: Math.round(bounds.y + point.y * factor)
          }) }))
        }
      }, geometry.points)
      const result = await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-File',
        resolve('tests/desktop/windows-hit-test.ps1'), '-WindowHandle', native.handle, '-PointsJson', JSON.stringify(native.points)], { windowsHide: true })
      await info.attach('caption-edge-' + maximized + '-' + zoom, { body: JSON.stringify({ geometry, native, hits: JSON.parse(result.stdout) }), contentType: 'application/json' })
      expect(JSON.parse(result.stdout), 'maximized=' + maximized + ', zoom=' + zoom + ': ' + JSON.stringify(geometry)).toEqual(
        geometry.points.map((point) => ({ name: point.name, hit: 1 }))
      )
    }
  }
})

test('Windows native hit regions distinguish drag, menu and caption controls', async () => {
  test.skip(process.platform !== 'win32', 'Windows nonclient hit testing only')
  const points = await page.evaluate(() => {
    const menu = document.querySelector('.app-title-bar-menu')!.getBoundingClientRect()
    const safe = document.querySelector('.app-title-bar-safe-area')!.getBoundingClientRect()
    const controlsWidth = window.innerWidth - safe.right
    const y = safe.height / 2
    return [
      { name: 'drag', x: safe.width / 2, y },
      { name: 'menu', x: menu.left + menu.width / 2, y },
      { name: 'minimize', x: safe.right + controlsWidth / 6, y },
      { name: 'maximize', x: safe.right + controlsWidth / 2, y },
      { name: 'close', x: safe.right + controlsWidth * 5 / 6, y }
    ]
  })
  const native = await app.evaluate(({ BrowserWindow, screen }, points) => {
    const win = BrowserWindow.getAllWindows()[0]
    const bounds = win.getContentBounds()
    const zoom = win.webContents.getZoomFactor()
    return {
      handle: win.getNativeWindowHandle().readBigUInt64LE().toString(),
      points: points.map((point) => ({ name: point.name, ...screen.dipToScreenPoint({
        x: Math.round(bounds.x + point.x * zoom), y: Math.round(bounds.y + point.y * zoom)
      }) }))
    }
  }, points)
  const result = await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-File',
    resolve('tests/desktop/windows-hit-test.ps1'), '-WindowHandle', native.handle, '-PointsJson', JSON.stringify(native.points)], { windowsHide: true })
  expect(JSON.parse(result.stdout)).toEqual([
    { name: 'drag', hit: 2 }, { name: 'menu', hit: 1 },
    { name: 'minimize', hit: 8 }, { name: 'maximize', hit: 9 }, { name: 'close', hit: 20 }
  ])
})
