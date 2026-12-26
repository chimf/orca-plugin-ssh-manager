import { FitAddon } from '@xterm/addon-fit'
import { Terminal, type ITheme } from '@xterm/xterm'
import { rpc, reportError } from './rpc.ts'

interface TerminalInstance {
  sessionId: string
  hostEl: HTMLDivElement
  term: Terminal
  fitAddon: FitAddon
  attached: boolean
  attaching?: { data: string; seq: number }[]
  seq: number
}

function resolveTerminalTheme(scheme: 'light' | 'dark'): ITheme {
  const styles = getComputedStyle(document.documentElement)
  const bg = styles.getPropertyValue('--orca-background').trim() || (scheme === 'light' ? '#ffffff' : '#111318')
  const fg = styles.getPropertyValue('--orca-foreground').trim() || (scheme === 'light' ? '#1e293b' : '#e6eaf2')
  const primary = styles.getPropertyValue('--orca-primary').trim() || '#3b82f6'

  if (scheme === 'light') {
    return {
      background: bg,
      foreground: fg,
      cursor: primary,
      cursorAccent: bg,
      selectionBackground: 'rgba(59, 130, 246, 0.25)',
      black: '#1e293b',
      red: '#dc2626',
      green: '#16a34a',
      yellow: '#ca8a04',
      blue: '#2563eb',
      magenta: '#9333ea',
      cyan: '#0891b2',
      white: '#e2e8f0',
      brightBlack: '#64748b',
      brightRed: '#ef4444',
      brightGreen: '#22c55e',
      brightYellow: '#eab308',
      brightBlue: '#3b82f6',
      brightMagenta: '#a855f7',
      brightCyan: '#06b6d4',
      brightWhite: '#f8fafc'
    }
  }
  return {
    background: bg,
    foreground: fg,
    cursor: primary,
    cursorAccent: bg,
    selectionBackground: 'rgba(59, 130, 246, 0.35)',
    black: '#1e222a',
    red: '#f87171',
    green: '#4ade80',
    yellow: '#facc15',
    blue: '#60a5fa',
    magenta: '#c084fc',
    cyan: '#22d3ee',
    white: '#e2e8f0',
    brightBlack: '#64748b',
    brightRed: '#fca5a5',
    brightGreen: '#86efac',
    brightYellow: '#fde047',
    brightBlue: '#93c5fd',
    brightMagenta: '#d8b4fe',
    brightCyan: '#67e8f9',
    brightWhite: '#ffffff'
  }
}

function resolveMonoFont(): string {
  const styles = getComputedStyle(document.documentElement)
  return (
    styles.getPropertyValue('--orca-font-mono').trim() ||
    'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace'
  )
}

export class TerminalManager {
  private readonly instances = new Map<string, TerminalInstance>()
  private stageEl: HTMLElement | null = null
  private activeSessionId: string | null = null
  private theme: 'light' | 'dark' = 'dark'
  private resizeObserver: ResizeObserver | null = null
  private resizeTimer: number | null = null

  mountStage(stageEl: HTMLElement, theme: 'light' | 'dark'): void {
    this.stageEl = stageEl
    this.theme = theme
    if (this.resizeObserver) this.resizeObserver.disconnect()
    this.resizeObserver = new ResizeObserver(() => {
      if (this.resizeTimer !== null) window.clearTimeout(this.resizeTimer)
      this.resizeTimer = window.setTimeout(() => {
        this.fitActive()
      }, 60)
    })
    this.resizeObserver.observe(stageEl)

    // Re-attach existing terminal host elements if stage was recreated
    for (const inst of this.instances.values()) {
      if (inst.hostEl.parentElement !== stageEl) {
        stageEl.appendChild(inst.hostEl)
      }
    }
    this.setActive(this.activeSessionId)
  }

  ensureSession(sessionId: string): TerminalInstance {
    const existing = this.instances.get(sessionId)
    if (existing) return existing

    const hostEl = document.createElement('div')
    hostEl.className = 'terminal-host hidden'
    if (this.stageEl) {
      this.stageEl.appendChild(hostEl)
    }

    const term = new Terminal({
      cursorBlink: true,
      fontFamily: resolveMonoFont(),
      fontSize: 13,
      lineHeight: 1.25,
      scrollback: 5000,
      theme: resolveTerminalTheme(this.theme),
      allowProposedApi: false
    })
    const fitAddon = new FitAddon()
    term.loadAddon(fitAddon)
    term.open(hostEl)

    // Keyboard shortcuts: Cmd/Ctrl+C copies if selection exists, Cmd/Ctrl+V pastes, Cmd/Ctrl+K clears
    term.attachCustomKeyEventHandler((ev) => {
      const mod = ev.metaKey || ev.ctrlKey
      if (ev.type === 'keydown' && mod && ev.key.toLowerCase() === 'c' && term.hasSelection()) {
        void navigator.clipboard?.writeText(term.getSelection()).catch(() => {})
        return false
      }
      if (ev.type === 'keydown' && mod && ev.key.toLowerCase() === 'k') {
        term.clear()
        return false
      }
      return true
    })

    // Right-click copies selection or pastes from clipboard
    hostEl.addEventListener('contextmenu', (e) => {
      e.preventDefault()
      if (term.hasSelection()) {
        void navigator.clipboard?.writeText(term.getSelection()).catch(() => {})
        term.clearSelection()
      } else {
        void navigator.clipboard
          ?.readText()
          .then((text) => {
            if (text) term.paste(text)
          })
          .catch(() => {})
      }
    })

    term.onData((data) => {
      void rpc('terminal.write', { sessionId, data }).then(({ ok }) => {
        if (!ok) reportError('终端已关闭，请重新连接')
      }).catch(reportError)
    })

    const inst: TerminalInstance = {
      sessionId,
      hostEl,
      term,
      fitAddon,
      attached: false,
      seq: 0
    }
    this.instances.set(sessionId, inst)
    return inst
  }

  async setActive(sessionId: string | null): Promise<void> {
    this.activeSessionId = sessionId
    for (const [id, inst] of this.instances.entries()) {
      inst.hostEl.classList.toggle('hidden', id !== sessionId)
    }
    if (!sessionId) return
    const inst = this.ensureSession(sessionId)
    inst.hostEl.classList.remove('hidden')

    if (!inst.attached && !inst.attaching) {
      inst.attaching = []
      try {
        const res = await rpc('session.attach', { sessionId })
        if (this.instances.get(sessionId) !== inst) return
        inst.attached = true
        inst.seq = res.seq
        if (res.scrollback) inst.term.write(res.scrollback)
        for (const chunk of inst.attaching) this.write(sessionId, chunk.data, chunk.seq)
      } catch (err) {
        reportError(err)
      } finally {
        inst.attaching = undefined
      }
    }

    window.requestAnimationFrame(() => {
      if (this.activeSessionId !== sessionId || this.instances.get(sessionId) !== inst) return
      this.fitActive()
      inst.term.focus()
    })
  }

  write(sessionId: string, data: string, seq: number): void {
    const inst = this.instances.get(sessionId)
    if (!inst || seq <= inst.seq) return
    if (!inst.attached) {
      inst.attaching?.push({ data, seq })
      return
    }
    inst.seq = seq
    inst.term.write(data)
  }

  clear(sessionId: string): void {
    this.instances.get(sessionId)?.term.clear()
  }

  getDimensions(): { cols: number; rows: number } {
    if (this.activeSessionId) {
      const inst = this.instances.get(this.activeSessionId)
      if (inst) return { cols: inst.term.cols || 100, rows: inst.term.rows || 30 }
    }
    return { cols: 100, rows: 30 }
  }

  fitActive(): void {
    if (!this.activeSessionId) return
    const inst = this.instances.get(this.activeSessionId)
    if (!inst || inst.hostEl.classList.contains('hidden')) return
    try {
      inst.fitAddon.fit()
      const cols = inst.term.cols
      const rows = inst.term.rows
      if (cols > 0 && rows > 0) {
        void rpc('terminal.resize', { sessionId: inst.sessionId, cols, rows }).catch(() => {})
      }
    } catch {
      // Stage may not have measurable layout yet
    }
  }

  updateTheme(theme: 'light' | 'dark'): void {
    this.theme = theme
    const xtermTheme = resolveTerminalTheme(theme)
    const fontFamily = resolveMonoFont()
    for (const inst of this.instances.values()) {
      inst.term.options.theme = xtermTheme
      inst.term.options.fontFamily = fontFamily
    }
  }

  disposeSession(sessionId: string): void {
    const inst = this.instances.get(sessionId)
    if (!inst) return
    this.instances.delete(sessionId)
    try {
      inst.term.dispose()
    } catch {
      // ignore
    }
    inst.hostEl.remove()
    if (this.activeSessionId === sessionId) {
      this.activeSessionId = null
    }
  }
}
