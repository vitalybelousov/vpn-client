import { contextBridge, ipcRenderer } from 'electron'
import { CHANNEL, METHODS, type AppState, type Bridge } from '../shared/vpn.ts'

const api = Object.fromEntries(METHODS.map((m) => [m, (...args: unknown[]) => ipcRenderer.invoke(CHANNEL(m), ...args)])) as unknown as Bridge
contextBridge.exposeInMainWorld('tonnel', {
  ...api,
  onState: (cb: (s: AppState) => void) => {
    const f = (_e: unknown, s: AppState) => cb(s)
    ipcRenderer.on(CHANNEL('push'), f)
    return () => ipcRenderer.off(CHANNEL('push'), f)
  },
  onPopup: (cb: (open: boolean) => void) => {
    const f = (_e: unknown, open: boolean) => cb(open)
    ipcRenderer.on(CHANNEL('popup'), f)
    return () => ipcRenderer.off(CHANNEL('popup'), f)
  },
} satisfies Bridge)
