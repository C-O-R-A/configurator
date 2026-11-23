// crash-test.js — temporary diagnostic, safe to delete.
// Opens a window with one CORA setting at a time to find what crashes Electron.
// Usage: npx electron crash-test.js <plain|icon|preload|full>
const { app, BrowserWindow } = require('electron')
const path = require('path')

const mode = process.argv.find(a => ['plain', 'icon', 'preload', 'full'].includes(a)) || 'plain'

app.whenReady().then(() => {
  const opts = { width: 600, height: 400, title: `crash test: ${mode}` }
  if (mode === 'icon' || mode === 'full') opts.icon = path.join(__dirname, 'assets', 'icon.png')
  if (mode === 'preload' || mode === 'full') {
    opts.webPreferences = {
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(__dirname, 'preload.js'),
    }
  }
  const win = new BrowserWindow(opts)
  win.loadURL(`data:text/html,<h2 style="font-family:sans-serif">crash test: ${mode}</h2>`)
  console.log(`window opened (${mode})`)
  setTimeout(() => app.quit(), 4000)
})
