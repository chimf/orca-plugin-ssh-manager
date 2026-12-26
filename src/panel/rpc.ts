import type { PluginPanelEvents, PluginRequestInput, PluginRequestOutput, PluginRequests } from 'orca'
import { toJson } from '../shared/format.ts'
import '../shared/protocol.ts'

export async function rpc<K extends keyof PluginRequests>(
  name: K,
  input?: PluginRequestInput<K>,
  timeoutMs = 60_000
): Promise<PluginRequestOutput<K>> {
  const api = window.orca
  if (!api?.plugin?.request) {
    throw new Error('Orca 插件通信通道未就绪')
  }
  // postMessage preserves undefined fields, but Orca validates input as JSON before dispatch.
  // Omitted credentials mean “keep”, while explicit null means “clear”.
  const payload = input === undefined ? undefined : toJson(input)
  return api.plugin.request(name, payload as never, { timeoutMs })
}

export function onWorkerEvent<K extends keyof PluginPanelEvents>(
  event: K,
  handler: (payload: PluginPanelEvents[K]) => void
): () => void {
  const api = window.orca
  if (!api?.plugin?.on) return () => {}
  const disposable = api.plugin.on(event, handler as never)
  return () => disposable.dispose()
}

export function showToast(message: string, kind: 'info' | 'success' | 'warning' | 'error' = 'info', durationMs = 3600): void {
  const root = document.getElementById('toast-root')
  if (!root) return
  const el = document.createElement('div')
  el.className = `toast ${kind}`
  el.textContent = message
  root.appendChild(el)
  setTimeout(() => {
    el.remove()
  }, durationMs)
}

export async function saveEditCopy(editId: string): Promise<void> {
  const result = await rpc('edit.saveLocalCopyTo', { editId, pickFolder: true }, 120_000)
  if (result.savedPath) showToast('本地副本已另存到 ' + result.savedPath, 'success')
}

export function reportError(err: unknown): void {
  showToast(err instanceof Error ? err.message : String(err), 'error')
}
