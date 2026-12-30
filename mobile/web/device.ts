import { Capacitor, registerPlugin } from '@capacitor/core'

/** Files copied into the app, and the names of those that could not be. */
export interface Picked {
  paths: string[]
  failed: string[]
}

/** What the app's own Android code does for the page (HostPlugin.java). */
export interface Device {
  /** For the chat, photos are made ready to send (see Photos.java). */
  pickFiles(options: { multiple: boolean; forChat?: boolean }): Promise<Picked>
  pickPhotos(): Promise<Picked>
  takePhoto(): Promise<Picked>
  /** Whether another app shared something that takeShared hasn't fetched yet. */
  isShareWaiting(): Promise<{ waiting: boolean }>
  takeShared(): Promise<Picked & { text: string }>
  addListener(event: 'shared', listener: () => void): Promise<unknown>
  saveFile(options: { path: string; name: string }): Promise<{ saved: boolean }>
  shareFile(options: { path: string; name: string }): Promise<void>
  openUrl(options: { url: string }): Promise<void>
  copyImage(options: { path: string }): Promise<void>
  /** Keeps the app running in the background until the backend has nothing left to do. */
  keepAlive(): Promise<void>
  setTheme(options: { dark: boolean }): Promise<void>
  renderCreate(options: { id: string; width: number; height: number; javascript: boolean }): Promise<void>
  renderLoad(options: { id: string; path?: string; blobId?: string }): Promise<void>
  /** Runs a script; an expression's result (awaited) comes back as JSON text. */
  renderExec(options: { id: string; path: string; expression: boolean }): Promise<{ json: string }>
  renderPdf(options: { id: string; path: string }): Promise<void>
  renderDestroy(options: { id: string }): Promise<void>
}

export const isPhone = Capacitor.isNativePlatform()

/** On a PC, the same jobs done with what a browser has. Enough to try the app out, not to ship. */
function pcDevice(): Device {
  const frames = new Map<string, HTMLIFrameElement>()
  const frame = (id: string) => {
    const found = frames.get(id)
    if (!found) throw new Error('No such page')
    return found
  }
  const readText = async (path: string) => (await fetch(`/__dev/file?path=${encodeURIComponent(path)}`)).text()
  const upload = async (files: File[]): Promise<Picked> => ({
    paths: await Promise.all(files.map(async (file) => {
      const response = await fetch(`/__dev/upload?name=${encodeURIComponent(file.name)}`, { method: 'POST', body: file })
      return response.text()
    })),
    failed: []
  })
  const pick = (multiple: boolean, accept = '') => new Promise<Picked>((done, fail) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.multiple = multiple
    input.accept = accept
    input.oncancel = () => done({ paths: [], failed: [] })
    input.onchange = () => { upload([...(input.files ?? [])]).then(done, fail) }
    input.click()
  })
  // In the browser's console: __rlShare('some text', files)
  let shared: { text: string; files: File[] } | null = null
  const onShared: (() => void)[] = []
  Object.assign(window, {
    __rlShare: (text = '', files: File[] = []) => {
      shared = { text, files }
      for (const listener of onShared) listener()
    }
  })
  return {
    pickFiles: ({ multiple }) => pick(multiple),
    pickPhotos: () => pick(true, 'image/*'),
    takePhoto: () => pick(false, 'image/*'),
    async isShareWaiting() { return { waiting: shared !== null } },
    async takeShared() {
      const { text, files } = shared ?? { text: '', files: [] }
      shared = null
      return { text, ...await upload(files) }
    },
    async addListener(_event, listener) { onShared.push(listener) },
    async saveFile({ path, name }) {
      const link = document.createElement('a')
      link.href = `/__dev/file?path=${encodeURIComponent(path)}`
      link.download = name
      // Fetched first: the backend deletes its copy once this returns.
      link.href = URL.createObjectURL(await (await fetch(link.href)).blob())
      link.click()
      return { saved: true }
    },
    async shareFile(options) { await this.saveFile(options) },
    async openUrl({ url }) { window.open(url, '_blank', 'noopener') },
    async copyImage() { throw new Error('Copying images works on the phone only') },
    async keepAlive() {},
    async setTheme() {},
    async renderCreate({ id, width, height }) {
      const element = document.createElement('iframe')
      element.style.cssText = `position:fixed;left:-9999px;width:${width}px;height:${height}px`
      document.body.append(element)
      frames.set(id, element)
    },
    async renderLoad({ id, path }) {
      if (!path) throw new Error('Video frames work on the phone only')
      const html = await readText(path)
      await new Promise((done) => {
        frame(id).onload = done
        frame(id).srcdoc = html
      })
    },
    async renderExec({ id, path, expression }) {
      const page = frame(id).contentWindow as Window & { __result?: unknown }
      const run = page.document.createElement('script')
      const code = await readText(path)
      run.src = URL.createObjectURL(new Blob([expression ? `globalThis.__result = ${code}` : code]))
      await new Promise((done, fail) => {
        run.onload = done
        run.onerror = () => fail(new Error('The script did not run'))
        page.document.head.append(run)
      })
      return { json: expression ? JSON.stringify((await page.__result) ?? null) : 'null' }
    },
    async renderPdf() { throw new Error('PDFs are made on the phone only') },
    async renderDestroy({ id }) {
      frames.get(id)?.remove()
      frames.delete(id)
    }
  }
}

export const device: Device = isPhone ? registerPlugin<Device>('RedLedgerHost') : pcDevice()
