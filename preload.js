// preload.js
//
// Runs before the CORA page loads and exposes a small, safe API for reading
// and writing .cora design files on the user's disk. The page itself never
// gets Node or general file system access; it can only ask the main process
// (electron.js) to do these few things.

const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('coraFiles', {
  /** Shows a "Save as" dialog and writes the file. Resolves to {path, name} or null. */
  saveAs: (text, suggestedName) =>
    ipcRenderer.invoke('cora:save-as', { text, suggestedName }),

  /** Overwrites a file the user previously chose. Resolves to {path, name}. */
  write: (filePath, text) =>
    ipcRenderer.invoke('cora:write', { path: filePath, text }),

  /** Same as write, but blocks until done. Only for the final save on close. */
  writeSync: (filePath, text) =>
    ipcRenderer.sendSync('cora:write-sync', { path: filePath, text }),

  /** Shows an "Open" dialog. Resolves to {path, name, text} or null. */
  open: () => ipcRenderer.invoke('cora:open'),

  /** Re-reads a file the user previously chose. Resolves to {path, name, text} or null if gone. */
  read: (filePath) => ipcRenderer.invoke('cora:read', { path: filePath }),
})
