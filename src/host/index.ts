import type { DshAttachmentStoreLike, DshLlmServiceLike } from '../analyzer/llm-provider.ts'
import type { VideoKbConfig } from '../shared/types.ts'
import { VideoKbApplication, type ApplicationOverrides } from './application.ts'
import { createVideoKbBotHandler, type DshLinkRouterLike } from './bot-handler.ts'
import { createDshRoute } from './routes.ts'
import { createVideoKbTools, type DshToolDefinition } from './tools.ts'

export const name = 'video-kb'
export const VERSION = '0.1.0'
export const inject = ['webServer', 'tools']

export interface DshHostContext {
  tools?: { register(tool: DshToolDefinition): () => void }
  webServer?: { register(route: ReturnType<typeof createDshRoute>): () => void }
  llm?: DshLlmServiceLike
  agentDefaultModel?: { currentSelection?(): { provider?: string; model?: string } }
  get?(name: string, strict?: boolean): unknown
  on?(event: string, listener: (...args: unknown[]) => void): (() => void) | void
  effect?(callback: () => (() => void) | void, label?: string): unknown
  logger?: { info?(msg: string): void; warn?(msg: string): void; error?(msg: string): void }
}

const INJECTED_SET = new Set<string>(inject)

function getService<T>(ctx: DshHostContext, key: string): T | undefined {
  // Cordis 4 铁律：存在 ctx.get 时，对未声明在 inject 里的软读服务（如 llm、agentDefaultModel、dshLinkRouter）
  // 必须只走 ctx.get(key, false)，绝不可回落到 ctx[key]，否则 Cordis 严格代理会抛 "cannot get property without inject" 导致插件回滚卸载！
  if (typeof ctx.get === 'function') {
    try {
      const fromGet = ctx.get(key, false)
      if (fromGet !== undefined && fromGet !== null) return fromGet as T
    } catch {
      // ignore
    }
    if (!INJECTED_SET.has(key)) return undefined
  }
  try {
    const direct = (ctx as Record<string, unknown>)[key]
    return direct === undefined || direct === null ? undefined : (direct as T)
  } catch {
    return undefined
  }
}

export function apply(
  ctx: DshHostContext,
  rawConfig?: Partial<VideoKbConfig> & Record<string, unknown>,
  overrides?: ApplicationOverrides,
): { app: VideoKbApplication; dispose: () => void } {
  const getDshLlm = () => overrides?.dshLlm ?? getService<DshLlmServiceLike>(ctx, 'llm')
  const getDshDefaultModel = () => overrides?.dshDefaultModel ?? getService<DshHostContext['agentDefaultModel']>(ctx, 'agentDefaultModel')
  const getDshAttachments = () => overrides?.dshAttachments ?? getService<DshAttachmentStoreLike>(ctx, 'attachments')
  const app = new VideoKbApplication(rawConfig, {
    ...overrides,
    dshLlm: getDshLlm(),
    dshDefaultModel: getDshDefaultModel(),
    dshAttachments: getDshAttachments(),
    getDshLlm,
    getDshDefaultModel,
    getDshAttachments,
  })

  const disposers: Array<() => void> = []
  let disposed = false
  const dispose = (): void => {
    if (disposed) return
    disposed = true
    for (const fn of disposers.reverse()) {
      try { fn() } catch { /* ignore cleanup error */ }
    }
  }

  const own = (fn: () => void, label: string): void => {
    disposers.push(fn)
    ctx.effect?.(() => fn, label)
  }

  own(() => app.close(), 'video-kb: database')

  const tools = getService<DshHostContext['tools']>(ctx, 'tools')
  if (tools && typeof tools.register === 'function') {
    for (const tool of createVideoKbTools(app)) {
      own(tools.register(tool), `video-kb: tool:${tool.name}`)
    }
  } else {
    ctx.logger?.warn?.('[video-kb] DSH tools 服务不可用，跳过 Agent Tool 注册')
  }

  const webServer = getService<DshHostContext['webServer']>(ctx, 'webServer')
  if (webServer && typeof webServer.register === 'function') {
    own(webServer.register(createDshRoute(app)), 'video-kb: webServer')
  } else {
    ctx.logger?.warn?.('[video-kb] DSH webServer 不可用，跳过面板路由注册')
  }

  // Soft-bind to dsh-link's pluggable LinkDispatcher (works regardless of plugin load order)
  let unregisterBotHandler: (() => void) | null = null
  const bindLinkRouter = (router: DshLinkRouterLike | undefined) => {
    if (!router || typeof router.registerHandler !== 'function') return
    try {
      if (unregisterBotHandler) {
        try { unregisterBotHandler() } catch { /* ignore */ }
      }
      unregisterBotHandler = router.registerHandler(createVideoKbBotHandler(app))
      ctx.logger?.info?.('[video-kb] 已接入 dsh-link 微信机器人链接分发器')
    } catch (err) {
      ctx.logger?.warn?.(`[video-kb] 接入 dsh-link 失败（已忽略，不影响主功能）：${err instanceof Error ? err.message : String(err)}`)
    }
  }
  try {
    bindLinkRouter(
      getService<DshLinkRouterLike>(ctx, 'dshLinkRouter')
        ?? ((globalThis as Record<PropertyKey, unknown>)[Symbol.for('dsh-link:router')] as DshLinkRouterLike | undefined),
    )
    if (typeof ctx.on === 'function') {
      const offReady = ctx.on('dsh-link:router-ready', (router: unknown) => {
        bindLinkRouter(router as DshLinkRouterLike)
      })
      if (typeof offReady === 'function') own(offReady, 'video-kb: dsh-link router listener')
    }
  } catch (err) {
    ctx.logger?.warn?.(`[video-kb] 监听 dsh-link 路由事件失败（已忽略）：${err instanceof Error ? err.message : String(err)}`)
  }
  own(() => {
    if (unregisterBotHandler) {
      unregisterBotHandler()
      unregisterBotHandler = null
    }
  }, 'video-kb: dsh-link handler')

  ctx.logger?.info?.(`[video-kb] 插件已启动（dataRoot=${app.config.dataRoot}）`)
  return { app, dispose }
}
