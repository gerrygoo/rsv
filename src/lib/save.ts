/**
 * Where the recovered MOV goes. Outputs are 10+ GB, so nothing may be held in memory:
 *
 * - Chromium: File System Access save dialog, written straight to the chosen file.
 * - Firefox / Safari: Origin Private File System (disk-backed, in the browser profile),
 *   then a blob URL of that file is downloaded. The File from OPFS is disk-backed too.
 */
import type { StreamTargetChunk } from 'mediabunny'

export interface SaveTarget {
  writable: WritableStream<StreamTargetChunk>
  /** Called after a successful mux. For OPFS this triggers the download. */
  finish(): Promise<void>
  /** Called on failure/cancel: remove partial output where we can. */
  abort(): Promise<void>
  kind: 'picker' | 'opfs'
}

type SavePicker = (opts: {
  suggestedName?: string
  types?: { description: string; accept: Record<string, string[]> }[]
}) => Promise<FileSystemFileHandle>

export const hasSavePicker = () => typeof (window as unknown as { showSaveFilePicker?: unknown }).showSaveFilePicker === 'function'

export async function pickTarget(name: string, bytesNeeded: number): Promise<SaveTarget> {
  if (hasSavePicker()) {
    const picker = (window as unknown as { showSaveFilePicker: SavePicker }).showSaveFilePicker
    const handle = await picker({
      suggestedName: name,
      types: [{ description: 'QuickTime movie', accept: { 'video/quicktime': ['.mov'] } }],
    })
    const w = await handle.createWritable()
    return {
      kind: 'picker',
      writable: w as unknown as WritableStream<StreamTargetChunk>,
      async finish() {},
      async abort() {
        await w.abort().catch(() => {})
      },
    }
  }

  const est = await navigator.storage?.estimate?.()
  if (est?.quota !== undefined && est.usage !== undefined && est.quota - est.usage < bytesNeeded * 1.02) {
    const gb = (n: number) => (n / 1e9).toFixed(1) + ' GB'
    throw new Error(
      `This browser only lets the page use ${gb(est.quota - est.usage)} of disk, and the output needs ~${gb(bytesNeeded)}. ` +
        `Use Chrome or Edge, which save straight to a file you pick.`,
    )
  }
  await navigator.storage.persist?.().catch(() => false)
  const root = await navigator.storage.getDirectory()
  await clearOpfs(root)
  const handle = await root.getFileHandle(name, { create: true })
  const w = await handle.createWritable()
  return {
    kind: 'opfs',
    writable: w as unknown as WritableStream<StreamTargetChunk>,
    async finish() {
      const file = await handle.getFile()
      const url = URL.createObjectURL(file)
      const a = document.createElement('a')
      a.href = url
      a.download = name
      a.click()
      // keep the URL alive; the OPFS copy is cleared on the next run or via "clear"
    },
    async abort() {
      await w.abort().catch(() => {})
      await root.removeEntry(name).catch(() => {})
    },
  }
}

export async function clearOpfs(root?: FileSystemDirectoryHandle) {
  try {
    root ??= await navigator.storage.getDirectory()
    const names: string[] = []
    for await (const k of (root as unknown as { keys(): AsyncIterable<string> }).keys()) names.push(k)
    for (const n of names) await root.removeEntry(n).catch(() => {})
  } catch {
    /* OPFS unavailable */
  }
}
