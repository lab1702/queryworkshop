/** Stand-ins for the parts of Electron the main process works with, for tests that run without it. */
import { EventEmitter } from 'node:events'
import type { BrowserWindow, IpcMain, MessageBoxOptions } from 'electron'

/** What an event that can be called off was told. */
export interface FakeEvent {
  prevented: boolean
  preventDefault(): void
}
export const fakeEvent = (): FakeEvent => ({
  prevented: false,
  preventDefault() {
    this.prevented = true
  }
})

/** The page of a window: what is sent to it is kept. */
export class FakePage extends EventEmitter {
  crashed = false
  loading = false
  destroyed = false
  reloads = 0
  readonly sent: unknown[][] = []
  readonly session = { flushStorageData: (): void => undefined }
  openHandler: (details: { url: string }) => { action: string } = () => ({ action: 'allow' })
  isCrashed = (): boolean => this.crashed
  isLoadingMainFrame = (): boolean => this.loading
  isDestroyed = (): boolean => this.destroyed
  getURL = (): string => 'file:///app/index.html'
  reload = (): void => void this.reloads++
  send = (...message: unknown[]): void => void this.sent.push(message)
  setWindowOpenHandler = (handler: typeof this.openHandler): void => void (this.openHandler = handler)
}

/** A window. What is done to it is kept in `done`, in order. */
export class FakeWindow extends EventEmitter {
  readonly webContents = new FakePage()
  destroyed = false
  minimized = false
  readonly done: string[] = []
  constructor(private readonly noted: (what: string) => void = () => undefined) {
    super()
  }
  private note(what: string): void {
    this.done.push(what)
    this.noted(what)
  }
  isDestroyed = (): boolean => this.destroyed
  isMinimized = (): boolean => this.minimized
  restore = (): void => this.note('restore')
  hide = (): void => this.note('hide')
  show = (): void => this.note('show')
  focus = (): void => this.note('focus')
  close = (): void => this.note('close')
  /** As the code under test knows it. */
  get asWindow(): BrowserWindow {
    return this as unknown as BrowserWindow
  }
}

/** ipcMain: says something as a page, or asks something as one. */
export class FakeIpc extends EventEmitter {
  private readonly handlers = new Map<string, (event: { sender: unknown }, ...args: unknown[]) => unknown>()
  handle = (channel: string, handler: (event: { sender: unknown }, ...args: unknown[]) => unknown): void =>
    void this.handlers.set(channel, handler)
  /** What a page that asks gets. An error is a rejection, as it is over the real channel. */
  async invoke(channel: string, sender: unknown, ...args: unknown[]): Promise<unknown> {
    return this.handlers.get(channel)!({ sender }, ...args)
  }
  get asIpc(): IpcMain {
    return this as unknown as IpcMain
  }
}

/** Dialogs that answer what they are told to, and keep what they were asked. */
export class FakeDialogs {
  readonly boxes: MessageBoxOptions[] = []
  readonly opened: { filters?: { name: string; extensions: string[] }[]; properties?: string[]; title?: string }[] = []
  readonly saved: { defaultPath?: string; filters?: { name: string; extensions: string[] }[]; title?: string; message?: string }[] = []
  response = 0
  /** Whether the box of a question is ticked. */
  checked = false
  /** The files picked; none is Cancel. */
  picked: string[] = []
  /** Something that happens while the dialog is up. */
  meanwhile: () => void = () => undefined
  showMessageBox = async (_window: unknown, options: MessageBoxOptions): Promise<{ response: number; checkboxChecked: boolean }> => {
    this.boxes.push(options)
    this.meanwhile()
    return { response: this.response, checkboxChecked: this.checked }
  }
  showOpenDialog = async (_window: unknown, options: (typeof this.opened)[number]): Promise<{ canceled: boolean; filePaths: string[] }> => {
    this.opened.push(options)
    this.meanwhile()
    return { canceled: this.picked.length === 0, filePaths: this.picked }
  }
  showSaveDialog = async (_window: unknown, options: (typeof this.saved)[number]): Promise<{ canceled: boolean; filePath: string }> => {
    this.saved.push(options)
    this.meanwhile()
    return { canceled: this.picked.length === 0, filePath: this.picked[0] ?? '' }
  }
}
