// designActions.ts
//
// The Save / Save As / Open commands, shared by the top bar buttons and the
// keyboard shortcuts, plus how the design file is kept in sync in the
// desktop app:
//
//  • Every change is autosaved to the app's own data (see robotStore.ts).
//    That is the crash-safe copy and is restored on the next launch.
//  • The .cora file itself is written when you press Save and, in the
//    desktop app, when you close CORA.
//  • On launch, CORA checks whether the file was changed outside the app
//    (e.g. by git or a colleague) before it would overwrite it on close.

import { flushAutosave, useRobotStore } from '../store/robotStore'
import {
  canSaveWithoutAsking,
  designSignature,
  designToText,
  DesignFileError,
  fileTextSignature,
  forgetCurrentFile,
  isDesktopApp,
  parseDesign,
  readDesignFile,
  readRememberedFile,
  safeFileName,
  writeDesignFile,
  writeDesignFileNow,
} from './designFile'

function errorText(err: unknown) {
  return err instanceof Error ? err.message : String(err)
}

export function hasUnsavedChanges(): boolean {
  const { robotName, joints, savedSignature } = useRobotStore.getState()
  if (savedSignature === null) return joints.length > 0
  return designSignature(robotName, joints) !== savedSignature
}

export async function saveDesign({ saveAs = false } = {}): Promise<boolean> {
  const { robotName, joints, currentFileName, currentFilePath, markSaved } = useRobotStore.getState()
  const signature = designSignature(robotName, joints)
  try {
    const saved = await writeDesignFile(designToText(robotName, joints), {
      suggestedName: currentFileName ?? safeFileName(robotName),
      currentPath:   currentFilePath,
      saveAs:        saveAs || !canSaveWithoutAsking(currentFilePath),
    })
    if (saved === null) return false
    markSaved(saved.name, signature, saved.path)
    return true
  } catch (err) {
    console.error('Save failed:', err)
    alert(`Could not save the design.\n\n${errorText(err)}`)
    return false
  }
}

export async function openDesign(): Promise<boolean> {
  if (hasUnsavedChanges() &&
      !confirm('Your current design has unsaved changes. Open another design anyway?')) {
    return false
  }

  let picked: Awaited<ReturnType<typeof readDesignFile>>
  try {
    picked = await readDesignFile()
  } catch (err) {
    console.error('Open failed:', err)
    alert(`Could not open the file.\n\n${errorText(err)}`)
    return false
  }
  if (!picked) return false

  const { library, loadDesign, markSaved } = useRobotStore.getState()
  try {
    const design = parseDesign(picked.text, library)
    loadDesign(design.robotName, design.joints)
    markSaved(picked.name, designSignature(design.robotName, design.joints), picked.path)
    if (design.warnings.length > 0) {
      alert(`Opened "${picked.name}" with some changes:\n\n• ${design.warnings.join('\n• ')}`)
    }
    return true
  } catch (err) {
    forgetCurrentFile()
    console.error('Open failed:', err)
    alert(err instanceof DesignFileError
      ? err.message
      : `Could not open the file.\n\n${errorText(err)}`)
    return false
  }
}

// ─── Desktop app: keep the design file in sync ──────────────────────────────

/** Set once the startup check has run; until then CORA never writes the file on close. */
let fileCheckedThisSession = false

/**
 * Desktop app: runs once after the joint library has loaded. Makes sure the
 * remembered design file still exists and was not changed outside CORA.
 */
export async function checkDesignFileOnStartup(): Promise<void> {
  if (!isDesktopApp() || fileCheckedThisSession) return
  const { currentFilePath, currentFileName, savedSignature, markSaved } = useRobotStore.getState()

  if (!currentFilePath) {
    fileCheckedThisSession = true
    return
  }

  let file: Awaited<ReturnType<typeof readRememberedFile>>
  try {
    file = await readRememberedFile(currentFilePath)
  } catch (err) {
    console.error('Could not check the design file:', err)
    markSaved(null, null, null)
    fileCheckedThisSession = true
    alert(
      `CORA could not read "${currentFileName}" (${errorText(err)}).\n\n` +
      'Your design is still here. Use Save to save it to a file again.',
    )
    return
  }

  if (file === null) {
    // Moved or deleted outside CORA: do not recreate it at the old place.
    markSaved(null, null, null)
    fileCheckedThisSession = true
    alert(
      `"${currentFileName}" was moved or deleted.\n\n` +
      'Your design is still here. Use Save to save it to a file again.',
    )
    return
  }

  const onDisk = fileTextSignature(file.text)
  if (onDisk === savedSignature) {
    // Unchanged since CORA last wrote it. Any newer work in the app is
    // written to it on close.
    fileCheckedThisSession = true
    return
  }

  const { robotName, joints, library, loadDesign } = useRobotStore.getState()
  const inApp = designSignature(robotName, joints)

  if (onDisk === inApp) {
    // Changed outside, but to exactly what CORA has. Nothing to decide.
    markSaved(file.name, onDisk, file.path)
    fileCheckedThisSession = true
    return
  }

  const loadFromFile = onDisk !== null && confirm(
    `"${file.name}" was changed outside CORA since you last worked on it.\n\n` +
    'OK: load the version from the file.\n' +
    'Cancel: keep the version in CORA. The file will be overwritten when you save or close.',
  )

  if (loadFromFile) {
    try {
      const design = parseDesign(file.text, library)
      loadDesign(design.robotName, design.joints)
      markSaved(file.name, designSignature(design.robotName, design.joints), file.path)
      if (design.warnings.length > 0) {
        alert(`Loaded "${file.name}" with some changes:\n\n• ${design.warnings.join('\n• ')}`)
      }
    } catch (err) {
      alert(`Could not load "${file.name}".\n\n${errorText(err)}\n\nKeeping the version in CORA.`)
      markSaved(file.name, onDisk, file.path)
    }
  } else {
    // Keep the app version; remember what is on disk so the ● shows and the
    // file gets this version on the next save or close.
    markSaved(file.name, onDisk ?? '', file.path)
  }
  fileCheckedThisSession = true
}

/**
 * Desktop app: writes the design into its file as the window closes, if it
 * has a file and has changed. Designs never saved to a file stay in the
 * app's data and come back on the next launch.
 */
function writeDesignOnClose() {
  if (!isDesktopApp() || !fileCheckedThisSession) return
  const { robotName, joints, currentFileName, currentFilePath, markSaved } = useRobotStore.getState()
  if (!currentFilePath || !hasUnsavedChanges()) return

  if (writeDesignFileNow(currentFilePath, designToText(robotName, joints))) {
    markSaved(currentFileName, designSignature(robotName, joints), currentFilePath)
    flushAutosave()
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', writeDesignOnClose)
}
