import { PANEL_ID } from '../contracts.ts'
import { OrcaNavIcon } from './OrcaNavIcon.tsx'
import { OrcaWorkbenchPage, workbenchDictionaries } from './OrcaWorkbenchPage.tsx'

export { PANEL_ID }
export const NS = 'orca.workbench'
export const inject = ['slots', 'locale']

type Translate = (key: string) => string
type MainSlot = { name: 'main'; key: typeof PANEL_ID; locale: string; inject: () => { t: Translate } }
type SidebarSlot = { name: 'sidebar.panellist'; id: typeof PANEL_ID; order: number; locale: string; label: () => string }

interface ClientContext {
  effect(register: () => () => void, label: string): void
  locale: {
    register(namespace: string, dictionaries: typeof workbenchDictionaries): () => void
    bind(namespace: string): Translate
  }
  slots: {
    inject(name: MainSlot['name'] | SidebarSlot['name'], register: () => () => void): void
    register<T extends MainSlot | SidebarSlot>(slot: T, component: T extends MainSlot ? typeof OrcaWorkbenchPage : typeof OrcaNavIcon): () => void
  }
}

export function apply(ctx: ClientContext) {
  ctx.effect(() => ctx.locale.register(NS, workbenchDictionaries), 'orca-host: dictionaries')
  const t = ctx.locale.bind(NS)
  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main', key: PANEL_ID, locale: NS, inject: () => ({ t })
  }, OrcaWorkbenchPage))
  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist', id: PANEL_ID, order: 15, locale: NS, label: () => t('panel')
  }, OrcaNavIcon))
}
