import type { OrcaWorkerApi } from 'orca/worker'
import '../shared/protocol.ts'
import { registerWorkerHandlers, type WorkerRuntime } from './handlers.ts'

let activeRuntime: WorkerRuntime | null = null

export default function activate(orca: OrcaWorkerApi): void {
  activeRuntime = registerWorkerHandlers(orca)
}

export async function deactivate(): Promise<void> {
  if (activeRuntime) {
    const runtime = activeRuntime
    activeRuntime = null
    await runtime.dispose()
  }
}
