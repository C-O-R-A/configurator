const { app, BrowserWindow, ipcMain, dialog } = require('electron')
const { spawn } = require('child_process')
const path = require('path')
const fs = require('fs')

// ─── Design files (.cora) ────────────────────────────────────────────────────
// The page asks for these through preload.js. It may only overwrite or re-read
// files the user picked in a Save/Open dialog; that list is kept in the app's
// data folder so it survives restarts.

const DESIGN_EXT = '.cora'
const DESIGN_FILTERS = [{ name: 'CORA design', extensions: ['cora'] }]
const MAX_REMEMBERED_FILES = 50

let approvedPaths = new Set()

function approvedListPath() {
  return path.join(app.getPath('userData'), 'design-files.json')
}

function loadApprovedPaths() {
  try {
    const list = JSON.parse(fs.readFileSync(approvedListPath(), 'utf8'))
    if (Array.isArray(list)) approvedPaths = new Set(list.filter(p => typeof p === 'string'))
  } catch {
    approvedPaths = new Set()
  }
}

function approvePath(filePath) {
  approvedPaths.delete(filePath)
  approvedPaths.add(filePath) // most recent last
  const list = [...approvedPaths].slice(-MAX_REMEMBERED_FILES)
  approvedPaths = new Set(list)
  try {
    fs.writeFileSync(approvedListPath(), JSON.stringify(list, null, 2))
  } catch (err) {
    log(`Could not store design file list: ${err}`)
  }
}

function requireApproved(filePath) {
  if (typeof filePath !== 'string' || !approvedPaths.has(filePath)) {
    throw new Error('This file was not opened or saved through CORA. Use Save As or Open.')
  }
}

function withDesignExt(filePath) {
  return filePath.toLowerCase().endsWith(DESIGN_EXT) ? filePath : filePath + DESIGN_EXT
}

// Write to a temporary file first and then swap it in, so a crash halfway
// through never leaves a half-written design behind.
async function writeFileAtomic(filePath, text) {
  const tmp = `${filePath}.tmp-${process.pid}`
  await fs.promises.writeFile(tmp, text, 'utf8')
  await fs.promises.rename(tmp, filePath)
}

function writeFileAtomicSync(filePath, text) {
  const tmp = `${filePath}.tmp-${process.pid}`
  fs.writeFileSync(tmp, text, 'utf8')
  fs.renameSync(tmp, filePath)
}

function fileResult(filePath) {
  return { path: filePath, name: path.basename(filePath) }
}

function registerDesignFileHandlers() {
  loadApprovedPaths()

  ipcMain.handle('cora:save-as', async (event, { text, suggestedName }) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    const result = await dialog.showSaveDialog(win, {
      title: 'Save design',
      defaultPath: path.join(app.getPath('documents'), String(suggestedName || 'design.cora')),
      filters: DESIGN_FILTERS,
    })
    if (result.canceled || !result.filePath) return null
    const filePath = withDesignExt(result.filePath)
    await writeFileAtomic(filePath, String(text))
    approvePath(filePath)
    log(`Design saved as ${filePath}`)
    return fileResult(filePath)
  })

  ipcMain.handle('cora:write', async (_event, { path: filePath, text }) => {
    requireApproved(filePath)
    await writeFileAtomic(filePath, String(text))
    return fileResult(filePath)
  })

  // Synchronous variant, used while the window is closing.
  ipcMain.on('cora:write-sync', (event, { path: filePath, text }) => {
    try {
      requireApproved(filePath)
      writeFileAtomicSync(filePath, String(text))
      log(`Design written on close: ${filePath}`)
      event.returnValue = { ok: true }
    } catch (err) {
      log(`Design write on close failed: ${err}`)
      event.returnValue = { ok: false, error: String((err && err.message) || err) }
    }
  })

  ipcMain.handle('cora:open', async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender)
    const result = await dialog.showOpenDialog(win, {
      title: 'Open design',
      defaultPath: app.getPath('documents'),
      properties: ['openFile'],
      filters: DESIGN_FILTERS,
    })
    if (result.canceled || result.filePaths.length === 0) return null
    const filePath = result.filePaths[0]
    const text = await fs.promises.readFile(filePath, 'utf8')
    approvePath(filePath)
    return { ...fileResult(filePath), text }
  })

  // Re-reads a remembered file (startup check). null if it no longer exists.
  ipcMain.handle('cora:read', async (_event, { path: filePath }) => {
    requireApproved(filePath)
    try {
      const text = await fs.promises.readFile(filePath, 'utf8')
      return { ...fileResult(filePath), text }
    } catch (err) {
      if (err && err.code === 'ENOENT') return null
      throw err
    }
  })
}

let mainWindow
let backendProcess

const isPackaged = app.isPackaged

// Development mode (`npm run dev:desktop`): load the Vite dev server instead
// of the built frontend, so code changes appear instantly (hot reload), and
// restart the backend whenever its Python files change.
const DEV_SERVER_URL = 'http://127.0.0.1:5173'
const useDevServer = !isPackaged && process.argv.includes('--dev')

function log(message) {
  const line = `[CORA Electron] ${new Date().toISOString()} ${message}`
  console.log(line)

  try {
    const logPath = path.join(app.getPath('userData'), 'cora-electron.log')
    fs.appendFileSync(logPath, line + '\n')
  } catch (err) {
    console.error('Could not write Electron log:', err)
  }
}

function startBackend() {
  let backendPath
  let args
  let cwd
  let env

  if (isPackaged) {
    const backendBinaryName =
      process.platform === 'win32'
        ? 'cora-backend.exe'
        : 'cora-backend'

    backendPath = path.join(
      process.resourcesPath,
      'backend',
      backendBinaryName
    )

    cwd = path.join(process.resourcesPath, 'backend')

    env = {
      ...process.env,

      CORA_FRONTEND_DIST: path.join(
        process.resourcesPath,
        'frontend',
        'dist'
      ),

      JOINT_LIBRARY_PATH: path.join(
        process.resourcesPath,
        'joint_library'
      ),

      PYTHONUNBUFFERED: '1',
    }

    args = []
  } else {
    const pythonBinaryName =
      process.platform === 'win32'
        ? path.join('Scripts', 'python.exe')
        : path.join('bin', 'python3')

    backendPath = path.join(
      __dirname,
      '.venv',
      pythonBinaryName
    )

    args = [
      '-m',
      'uvicorn',
      'main:app',
      '--host',
      '127.0.0.1',
      '--port',
      '8000',
      ...(useDevServer ? ['--reload'] : []),
    ]

    cwd = path.join(__dirname, 'apps', 'backend')

    env = {
      ...process.env,
      JOINT_LIBRARY_PATH: path.join(
        __dirname,
        'packages',
        'joint_library'
      ),
    }
  }

  log(`Packaged: ${isPackaged}`)
  log(`Platform: ${process.platform}`)
  log(`Architecture: ${process.arch}`)
  log(`resourcesPath: ${process.resourcesPath}`)
  log(`backendPath: ${backendPath}`)
  log(`backend cwd: ${cwd}`)
  log(`CORA_FRONTEND_DIST: ${env.CORA_FRONTEND_DIST || '(not set)'}`)
  log(`JOINT_LIBRARY_PATH: ${env.JOINT_LIBRARY_PATH || '(not set)'}`)

  if (!fs.existsSync(backendPath)) {
    log(`ERROR: Backend executable does not exist: ${backendPath}`)

    if (isPackaged) {
      try {
        const backendDir = path.dirname(backendPath)
        log(`Backend directory contents: ${JSON.stringify(fs.readdirSync(backendDir))}`)
      } catch (err) {
        log(`Could not inspect backend directory: ${err}`)
      }
    }

    return
  }

  if (env.JOINT_LIBRARY_PATH) {
    const jointLibraryExists = fs.existsSync(env.JOINT_LIBRARY_PATH)

    log(`Joint library exists: ${jointLibraryExists}`)

    if (jointLibraryExists) {
      try {
        log(
          `Joint library contents: ${JSON.stringify(
            fs.readdirSync(env.JOINT_LIBRARY_PATH)
          )}`
        )

        const jointsDir = path.join(
          env.JOINT_LIBRARY_PATH,
          'joints'
        )

        log(`Joints directory: ${jointsDir}`)
        log(`Joints directory exists: ${fs.existsSync(jointsDir)}`)

        if (fs.existsSync(jointsDir)) {
          log(
            `Joint folders: ${JSON.stringify(
              fs.readdirSync(jointsDir)
            )}`
          )
        }
      } catch (err) {
        log(`Could not inspect joint library: ${err}`)
      }
    }
  }

  backendProcess = spawn(
    backendPath,
    args,
    {
      cwd,
      env,
      windowsHide: false,
    }
  )

  backendProcess.stdout.on('data', data => {
    const message = data.toString()
    console.log(`backend: ${message}`)
    log(`backend stdout: ${message.trimEnd()}`)
  })

  backendProcess.stderr.on('data', data => {
    const message = data.toString()
    console.error(`backend: ${message}`)
    log(`backend stderr: ${message.trimEnd()}`)
  })

  backendProcess.on('error', err => {
    log(`BACKEND PROCESS ERROR: ${err.stack || err}`)
  })

  backendProcess.on('exit', (code, signal) => {
    log(
      `BACKEND EXITED: code=${code}, signal=${signal}`
    )
  })

  log('Backend process started')
}

async function waitForBackend(maxAttempts = 40) {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const response = await fetch(
        'http://127.0.0.1:8000/api/health'
      )

      if (response.ok) {
        log(`Backend health check succeeded on attempt ${attempt + 1}`)
        return true
      }

      log(
        `Backend health check returned HTTP ${response.status}`
      )
    } catch (err) {
      log(
        `Backend health check attempt ${attempt + 1} failed: ${err.message}`
      )
    }

    await new Promise(resolve => setTimeout(resolve, 500))
  }

  log('ERROR: Backend did not become ready within timeout')
  return false
}

async function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,

    icon: path.join(
      __dirname,
      'assets',
      process.platform === 'win32'
        ? 'icon.ico'
        : 'icon.png'
    ),

    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(__dirname, 'preload.js'),
    },

    title: 'CORA Configurator',

    frame: true,
    autoHideMenuBar: false,
  })

  mainWindow.setMenuBarVisibility(true)

  const backendReady = await waitForBackend()

  if (!backendReady) {
    log('Loading application despite backend timeout')
  }

  try {
    const response = await fetch(
      'http://127.0.0.1:8000/api/joints'
    )

    log(
      `Startup /api/joints status: ${response.status}`
    )

    if (!response.ok) {
      const body = await response.text()
      log(
        `Startup /api/joints response body: ${body}`
      )
    }
  } catch (err) {
    log(
      `Could not test /api/joints during startup: ${err.stack || err}`
    )
  }

  if (useDevServer) {
    log(`Development mode: loading ${DEV_SERVER_URL}`)
    await waitForDevServer()
    await mainWindow.loadURL(DEV_SERVER_URL)
    return
  }

  await mainWindow.loadURL(
    'http://127.0.0.1:8000'
  )
}

// The Vite dev server is started alongside Electron and may need a moment.
async function waitForDevServer(maxAttempts = 60) {
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const response = await fetch(DEV_SERVER_URL)
      if (response.ok) return true
    } catch {
      // not up yet
    }
    await new Promise(resolve => setTimeout(resolve, 500))
  }
  log(`ERROR: Dev server did not start at ${DEV_SERVER_URL}`)
  return false
}

app.whenReady().then(async () => {
  log('CORA Electron starting')
  registerDesignFileHandlers()
  startBackend()
  await createWindow()
})

app.on('window-all-closed', () => {
  log('All Electron windows closed')

  if (backendProcess) {
    log('Stopping backend process')

    try {
      backendProcess.kill()
    } catch (err) {
      log(`Could not kill backend: ${err}`)
    }
  }

  app.quit()
})

app.on('before-quit', () => {
  log('Electron quitting')

  if (backendProcess) {
    try {
      backendProcess.kill()
    } catch (err) {
      log(`Could not kill backend during quit: ${err}`)
    }
  }
})
