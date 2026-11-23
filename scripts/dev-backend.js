#!/usr/bin/env node
// Starts the CORA backend (uvicorn with auto-reload) using the project's .venv.
// Works on Windows, macOS and Linux:  npm run dev:backend
//
// Windows venvs keep Python in .venv\Scripts\python.exe,
// macOS/Linux venvs in .venv/bin/python3 (or .venv/bin/python).

const { spawn } = require('child_process')
const fs = require('fs')
const path = require('path')

const ROOT = path.resolve(__dirname, '..')
const BACKEND_DIR = path.join(ROOT, 'apps', 'backend')
const VENV = path.join(ROOT, '.venv')
const PORT = process.env.CORA_BACKEND_PORT || '8000'

const candidates =
  process.platform === 'win32'
    ? [path.join(VENV, 'Scripts', 'python.exe')]
    : [path.join(VENV, 'bin', 'python3'), path.join(VENV, 'bin', 'python')]

const python = candidates.find(p => fs.existsSync(p))

if (!python) {
  const isWin = process.platform === 'win32'
  console.error('\nNo Python virtual environment found in .venv\n')
  console.error('Create it and install the backend packages, from the project folder:\n')
  if (isWin) {
    console.error('  python -m venv .venv')
    console.error('  .venv\\Scripts\\pip install -r apps\\backend\\requirements.txt\n')
  } else {
    console.error('  python3 -m venv .venv')
    console.error('  .venv/bin/pip install -r apps/backend/requirements.txt\n')
  }
  process.exit(1)
}

const args = [
  '-m', 'uvicorn', 'main:app',
  '--reload',
  '--host', '127.0.0.1',
  '--port', PORT,
]

console.log(`Starting backend: ${python} ${args.join(' ')}`)

const child = spawn(python, args, {
  cwd: BACKEND_DIR,
  stdio: 'inherit',
  env: {
    ...process.env,
    PYTHONUNBUFFERED: '1',
    JOINT_LIBRARY_PATH:
      process.env.JOINT_LIBRARY_PATH || path.join(ROOT, 'packages', 'joint_library'),
  },
})

child.on('error', err => {
  console.error(`Could not start the backend: ${err.message}`)
  process.exit(1)
})

child.on('exit', (code, signal) => {
  process.exit(code ?? (signal ? 1 : 0))
})

// Pass Ctrl+C / stop requests on to uvicorn so it shuts down cleanly.
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    if (!child.killed) child.kill(sig)
  })
}
