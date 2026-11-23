// designFile.ts
//
// The on-disk format for a saved CORA design (`.cora`, plain JSON) and the
// helpers that read and write it.
//
// What gets saved is only what the user designed: the robot name and, per
// joint, which library joint it is plus its name, pose and connections.
// Undo history, selection and the joint library itself are not saved.
//
// Each joint type's manifest is stored ONCE in `manifests` as a fallback.
// On load the copy from the current joint library wins, so fixes to a joint
// reach old designs; the embedded copy is only used if the joint has been
// removed from the library.

import { z } from 'zod'
import type { JointManifest, SceneJoint } from '../types/manifest'

export const DESIGN_FORMAT = 'cora-design'
export const DESIGN_SCHEMA_VERSION = 1
export const DESIGN_FILE_EXTENSION = '.cora'

const Vec3 = z.tuple([z.number(), z.number(), z.number()])
const ConnectorName = z.enum(['joint_in', 'joint_out']).nullable()

const SavedJointSchema = z.object({
  instanceId:       z.string().min(1),
  manifestId:       z.string().min(1),
  manifestVersion:  z.string().optional(),
  jointName:        z.string(),
  parentInstanceId: z.string().nullable(),
  input_connector:  ConnectorName,
  parent_connector: ConnectorName,
  localPosition:    Vec3,
  localRotation:    Vec3,
})
export type SavedJoint = z.infer<typeof SavedJointSchema>

const DesignFileV1Schema = z.object({
  format:        z.literal(DESIGN_FORMAT),
  schemaVersion: z.literal(1),
  savedAt:       z.string().optional(),
  robotName:     z.string(),
  joints:        z.array(SavedJointSchema),
  manifests:     z.record(z.string(), z.unknown()).default({}),
})
export type DesignFileV1 = z.infer<typeof DesignFileV1Schema>

export interface LoadedDesign {
  robotName: string
  joints:    SceneJoint[]
  /** Human-readable problems that were worked around while loading. */
  warnings:  string[]
}

export class DesignFileError extends Error {}

// ─── Writing ────────────────────────────────────────────────────────────────

export function serializeDesign(robotName: string, joints: SceneJoint[]): DesignFileV1 {
  const manifests: Record<string, JointManifest> = {}
  for (const j of joints) manifests[j.manifestId] ??= j.manifest

  return {
    format:        DESIGN_FORMAT,
    schemaVersion: DESIGN_SCHEMA_VERSION,
    savedAt:       new Date().toISOString(),
    robotName,
    joints: joints.map(j => ({
      instanceId:       j.instanceId,
      manifestId:       j.manifestId,
      manifestVersion:  j.manifest?.version,
      jointName:        j.jointName,
      parentInstanceId: j.parentInstanceId,
      input_connector:  j.input_connector,
      parent_connector: j.parent_connector,
      localPosition:    [...j.localPosition] as [number, number, number],
      localRotation:    [...j.localRotation] as [number, number, number],
    })),
    manifests,
  }
}

export function designToText(robotName: string, joints: SceneJoint[]): string {
  return JSON.stringify(serializeDesign(robotName, joints), null, 2) + '\n'
}

/**
 * A stable fingerprint of the design content (no timestamp), used to tell
 * whether there are unsaved changes.
 */
export function designSignature(robotName: string, joints: SceneJoint[]): string {
  return signatureOf(robotName, serializeDesign(robotName, joints).joints)
}

/**
 * The same fingerprint, computed straight from a file's text (without the
 * joint library), so the app can tell whether a file changed on disk.
 * Returns null if the text is not a readable design.
 */
export function fileTextSignature(text: string): string | null {
  try {
    const parsed = DesignFileV1Schema.safeParse(JSON.parse(text))
    return parsed.success ? signatureOf(parsed.data.robotName, parsed.data.joints) : null
  } catch {
    return null
  }
}

function signatureOf(robotName: string, joints: SavedJoint[]): string {
  // Fixed field order; the informational manifestVersion is left out.
  return JSON.stringify({
    robotName,
    joints: joints.map(j => [
      j.instanceId, j.manifestId, j.jointName, j.parentInstanceId,
      j.input_connector, j.parent_connector, j.localPosition, j.localRotation,
    ]),
  })
}

// ─── Reading ────────────────────────────────────────────────────────────────

export function parseDesign(text: string, library: JointManifest[]): LoadedDesign {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    throw new DesignFileError('This file is not a valid CORA design (it is not JSON).')
  }

  const header = z.object({ format: z.string(), schemaVersion: z.number() }).safeParse(raw)
  if (!header.success || header.data.format !== DESIGN_FORMAT) {
    throw new DesignFileError('This file is not a CORA design.')
  }
  if (header.data.schemaVersion > DESIGN_SCHEMA_VERSION) {
    throw new DesignFileError(
      'This design was saved by a newer version of CORA. Update the app to open it.',
    )
  }
  // Future: migrate older schemaVersions here before validating.

  const parsed = DesignFileV1Schema.safeParse(raw)
  if (!parsed.success) {
    const first = parsed.error.issues[0]
    throw new DesignFileError(
      `This design file is damaged (${first.path.join('.') || 'file'}: ${first.message}).`,
    )
  }
  return rebuildScene(parsed.data, library)
}

function rebuildScene(file: DesignFileV1, library: JointManifest[]): LoadedDesign {
  const warnings: string[] = []
  const byJid = new Map(library.map(m => [m.jid, m]))
  const ids = new Set<string>()
  const joints: SceneJoint[] = []

  for (const sj of file.joints) {
    if (ids.has(sj.instanceId)) {
      warnings.push(`Skipped a duplicate copy of joint "${sj.jointName}".`)
      continue
    }

    let manifest = byJid.get(sj.manifestId)
    if (!manifest) {
      const embedded = file.manifests[sj.manifestId] as JointManifest | undefined
      if (!embedded) {
        warnings.push(
          `Skipped "${sj.jointName}": joint type "${sj.manifestId}" is not in the joint library.`,
        )
        continue
      }
      manifest = embedded
      warnings.push(
        `Joint type "${sj.manifestId}" is no longer in the joint library. ` +
        `The copy saved in the file is used instead.`,
      )
    } else if (sj.manifestVersion && manifest.version && sj.manifestVersion !== manifest.version) {
      warnings.push(
        `Joint type "${sj.manifestId}" changed from version ${sj.manifestVersion} to ` +
        `${manifest.version} since this design was saved.`,
      )
    }

    ids.add(sj.instanceId)
    joints.push({
      instanceId:       sj.instanceId,
      manifestId:       sj.manifestId,
      manifest,
      localPosition:    sj.localPosition,
      localRotation:    sj.localRotation,
      parentInstanceId: sj.parentInstanceId,
      childInstanceIds: [],
      jointName:        sj.jointName,
      input_connector:  sj.input_connector,
      parent_connector: sj.parent_connector,
    })
  }

  // Children are derived from parents so the two can never disagree.
  const byId = new Map(joints.map(j => [j.instanceId, j]))
  for (const j of joints) {
    if (j.parentInstanceId === null) continue
    const parent = byId.get(j.parentInstanceId)
    if (!parent || parent === j) {
      j.parentInstanceId = null
      j.input_connector  = null
      j.parent_connector = null
      warnings.push(`"${j.jointName}" lost its parent joint and was detached.`)
      continue
    }
    parent.childInstanceIds.push(j.instanceId)
  }

  // Remove any connection loops (A → B → A) so the scene stays a tree.
  for (const j of joints) {
    const seen = new Set<string>([j.instanceId])
    let p = j.parentInstanceId ? byId.get(j.parentInstanceId) : undefined
    while (p) {
      if (seen.has(p.instanceId)) {
        const parent = byId.get(j.parentInstanceId!)
        if (parent) parent.childInstanceIds = parent.childInstanceIds.filter(id => id !== j.instanceId)
        j.parentInstanceId = null
        j.input_connector  = null
        j.parent_connector = null
        warnings.push(`"${j.jointName}" was part of a connection loop and was detached.`)
        break
      }
      seen.add(p.instanceId)
      p = p.parentInstanceId ? byId.get(p.parentInstanceId) : undefined
    }
  }

  return { robotName: file.robotName, joints, warnings: [...new Set(warnings)] }
}

// ─── Disk access ────────────────────────────────────────────────────────────
//
// Three ways to reach the disk, best first:
//  1. Desktop app (Electron): preload.js exposes `window.coraFiles`, which
//     writes real files by path. The path is remembered across restarts.
//  2. Chrome / Edge in a browser: the File System Access API. A real "Save as"
//     dialog; later saves overwrite the same file until the page reloads.
//  3. Firefox / Safari: download the file / pick it with a file input.

export interface SavedFile {
  name: string
  /** Full path on disk; only known in the desktop app. */
  path: string | null
}

interface CoraFilesBridge {
  saveAs(text: string, suggestedName: string): Promise<{ path: string; name: string } | null>
  write(path: string, text: string): Promise<{ path: string; name: string }>
  writeSync(path: string, text: string): { ok: boolean; error?: string }
  open(): Promise<{ path: string; name: string; text: string } | null>
  read(path: string): Promise<{ path: string; name: string; text: string } | null>
}

interface FileHandleLike {
  name: string
  getFile(): Promise<File>
  createWritable(): Promise<{ write(data: string): Promise<void>; close(): Promise<void> }>
}

type CoraWindow = Window & {
  coraFiles?: CoraFilesBridge
  showSaveFilePicker?: (opts: unknown) => Promise<FileHandleLike>
  showOpenFilePicker?: (opts: unknown) => Promise<FileHandleLike[]>
}

function desktopBridge(): CoraFilesBridge | null {
  return (window as CoraWindow).coraFiles ?? null
}

/** True when running inside the downloadable desktop app. */
export function isDesktopApp(): boolean {
  return desktopBridge() !== null
}

const pickerTypes = [{
  description: 'CORA design',
  accept: { 'application/json': [DESIGN_FILE_EXTENSION] },
}]

/** Browser only: handle of the file opened / saved this session. */
let currentHandle: FileHandleLike | null = null

export function forgetCurrentFile() {
  currentHandle = null
}

/**
 * Whether Save can write without showing a dialog. In the desktop app that
 * needs a remembered path; in a browser, a file picked during this session.
 */
export function canSaveWithoutAsking(currentPath: string | null): boolean {
  return isDesktopApp() ? currentPath !== null : currentHandle !== null
}

function isAbort(err: unknown) {
  return err instanceof DOMException && err.name === 'AbortError'
}

export function safeFileName(robotName: string) {
  const base = robotName.trim().replace(/[^\w.-]+/g, '_') || 'design'
  return base + DESIGN_FILE_EXTENSION
}

/**
 * Writes the design to disk. Asks for a location when `saveAs` is set or
 * there is no file yet. Returns where it was saved, or null if cancelled.
 */
export async function writeDesignFile(
  text: string,
  { suggestedName, currentPath = null, saveAs = false }:
    { suggestedName: string; currentPath?: string | null; saveAs?: boolean },
): Promise<SavedFile | null> {
  const bridge = desktopBridge()
  if (bridge) {
    if (currentPath && !saveAs) return bridge.write(currentPath, text)
    return bridge.saveAs(text, suggestedName)
  }

  const w = window as CoraWindow
  if (w.showSaveFilePicker) {
    try {
      if (!currentHandle || saveAs) {
        currentHandle = await w.showSaveFilePicker({ suggestedName, types: pickerTypes })
      }
      const writable = await currentHandle.createWritable()
      await writable.write(text)
      await writable.close()
      return { name: currentHandle.name, path: null }
    } catch (err) {
      if (isAbort(err)) return null
      throw err
    }
  }

  // Fallback: download.
  const blob = new Blob([text], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = suggestedName
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
  return { name: suggestedName, path: null }
}

/**
 * Desktop app only: writes the file synchronously. Used while the window is
 * closing, when there is no time to wait for an asynchronous write.
 */
export function writeDesignFileNow(path: string, text: string): boolean {
  const bridge = desktopBridge()
  if (!bridge) return false
  const result = bridge.writeSync(path, text)
  if (!result.ok) console.error('Could not write design on close:', result.error)
  return result.ok
}

/** Lets the user pick a design file. Returns null if they cancelled. */
export async function readDesignFile(): Promise<(SavedFile & { text: string }) | null> {
  const bridge = desktopBridge()
  if (bridge) return bridge.open()

  const w = window as CoraWindow
  if (w.showOpenFilePicker) {
    try {
      const [handle] = await w.showOpenFilePicker({ types: pickerTypes, multiple: false })
      const file = await handle.getFile()
      const text = await file.text()
      currentHandle = handle
      return { name: handle.name, path: null, text }
    } catch (err) {
      if (isAbort(err)) return null
      throw err
    }
  }

  // Fallback: hidden <input type="file">.
  return new Promise(resolve => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = `${DESIGN_FILE_EXTENSION},application/json`
    input.onchange = async () => {
      const file = input.files?.[0]
      if (!file) return resolve(null)
      currentHandle = null
      resolve({ name: file.name, path: null, text: await file.text() })
    }
    input.oncancel = () => resolve(null)
    input.click()
  })
}

/**
 * Desktop app only: re-reads a file the user saved or opened before.
 * Returns null if it no longer exists (or outside the desktop app).
 */
export async function readRememberedFile(path: string): Promise<(SavedFile & { text: string }) | null> {
  const bridge = desktopBridge()
  return bridge ? bridge.read(path) : null
}
