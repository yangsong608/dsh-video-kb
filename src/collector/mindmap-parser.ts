import zlib from 'node:zlib'
import crypto from 'node:crypto'
import type { MindMapNode } from '../shared/types.ts'

export interface ParsedNoteImport {
  title: string
  format: 'xmind' | 'mm' | 'markdown'
  mindmap: MindMapNode
  markdown: string
  summary: string
  keyPoints: string[]
}

function makeNodeId(prefix: string, idx: number, label: string): string {
  const hash = crypto.createHash('sha1').update(`${prefix}:${idx}:${label}`).digest('hex').slice(0, 6)
  return `${prefix}-${idx}-${hash}`
}

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
}

/**
 * 零依赖读取 ZIP 内指定路径的文件内容（支持 Stored=0 与 Deflate=8）。
 */
function extractZipEntry(buf: Buffer, targetNames: string[]): { name: string; data: Buffer } | null {
  const targetSet = new Set(targetNames.map(n => n.toLowerCase()))
  // 从尾部查找 End of Central Directory (0x06054b50)
  let eocdOffset = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65558); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i
      break
    }
  }
  if (eocdOffset === -1) return null

  const cdEntries = buf.readUInt16LE(eocdOffset + 10)
  let cdOffset = buf.readUInt32LE(eocdOffset + 16)

  for (let i = 0; i < cdEntries; i++) {
    if (cdOffset + 46 > buf.length || buf.readUInt32LE(cdOffset) !== 0x02014b50) break
    const method = buf.readUInt16LE(cdOffset + 10)
    const compSize = buf.readUInt32LE(cdOffset + 20)
    const nameLen = buf.readUInt16LE(cdOffset + 28)
    const extraLen = buf.readUInt16LE(cdOffset + 30)
    const commentLen = buf.readUInt16LE(cdOffset + 32)
    const localHeaderOffset = buf.readUInt32LE(cdOffset + 42)
    const name = buf.subarray(cdOffset + 46, cdOffset + 46 + nameLen).toString('utf8')
    cdOffset += 46 + nameLen + extraLen + commentLen

    if (!targetSet.has(name.toLowerCase())) continue
    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) continue

    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26)
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28)
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen
    const compData = buf.subarray(dataStart, dataStart + compSize)
    if (method === 0) {
      return { name, data: Buffer.from(compData) }
    }
    if (method === 8) {
      return { name, data: zlib.inflateRawSync(compData) }
    }
  }
  return null
}

function convertXmindJsonTopic(topic: Record<string, unknown>, depth = 0, counter = { n: 0 }): MindMapNode {
  const idx = counter.n++
  const label = String(topic.title ?? '未命名节点').trim() || '未命名节点'
  const childrenObj = topic.children as Record<string, unknown> | undefined
  const attached = Array.isArray(childrenObj?.attached) ? (childrenObj.attached as Array<Record<string, unknown>>) : []
  const detached = Array.isArray(childrenObj?.detached) ? (childrenObj.detached as Array<Record<string, unknown>>) : []
  const rawChildren = [...attached, ...detached]
  return {
    id: makeNodeId('xm', idx, label),
    label,
    kind: depth === 0 ? 'root' : depth === 1 ? 'category' : 'point',
    children: rawChildren.map(ch => convertXmindJsonTopic(ch, depth + 1, counter)),
  }
}

function parseXmindLegacyXml(xml: string, fallbackTitle: string): MindMapNode {
  const counter = { n: 0 }
  const root: MindMapNode = { id: makeNodeId('xmx', counter.n++, fallbackTitle), label: fallbackTitle, kind: 'root', children: [] }
  const stack: MindMapNode[] = [root]
  const tokenRe = /<(\/?)topic\b[^>]*>|<title[^>]*>([\s\S]*?)<\/title>/gi
  let match: RegExpExecArray | null
  let isFirstTopic = true
  while ((match = tokenRe.exec(xml)) !== null) {
    if (match[2] !== undefined) {
      const text = decodeXmlEntities(match[2].replace(/<[^>]+>/g, '').trim())
      if (text && stack.length > 0) {
        stack[stack.length - 1]!.label = text
      }
    } else if (match[1] === '/') {
      if (stack.length > 1) stack.pop()
    } else {
      if (isFirstTopic) {
        isFirstTopic = false
        continue
      }
      const node: MindMapNode = {
        id: makeNodeId('xmx', counter.n++, 'node'),
        label: '节点',
        kind: stack.length === 1 ? 'category' : 'point',
        children: [],
      }
      stack[stack.length - 1]!.children.push(node)
      stack.push(node)
    }
  }
  return root
}

/**
 * 解析 FreeMind / MindManager 兼容的 .mm XML 文件。
 */
export function parseFreemindXml(xml: string, fallbackTitle = '思维导图'): MindMapNode {
  const counter = { n: 0 }
  const tagRe = /<(\/?)node\b([^>]*?)(\/?)>/gi
  const stack: MindMapNode[] = []
  let root: MindMapNode | null = null
  let match: RegExpExecArray | null

  while ((match = tagRe.exec(xml)) !== null) {
    const isClose = match[1] === '/'
    const attrs = match[2] ?? ''
    const isSelfClose = match[3] === '/'

    if (isClose) {
      if (stack.length > 1) stack.pop()
      continue
    }

    const textMatch = attrs.match(/\bTEXT\s*=\s*"([^"]*)"/i) ?? attrs.match(/\bTEXT\s*=\s*'([^']*)'/i)
    const label = decodeXmlEntities((textMatch?.[1] ?? '').trim()) || (root ? '未命名节点' : fallbackTitle)
    const node: MindMapNode = {
      id: makeNodeId('mm', counter.n++, label),
      label,
      kind: !root ? 'root' : stack.length === 1 ? 'category' : 'point',
      children: [],
    }
    if (!root) {
      root = node
    } else {
      stack[stack.length - 1]!.children.push(node)
    }
    if (!isSelfClose) {
      stack.push(node)
    }
  }

  return root ?? { id: makeNodeId('mm', 0, fallbackTitle), label: fallbackTitle, kind: 'root', children: [] }
}

/**
 * 解析 Markdown 标题与缩进列表为 MindMapNode 树。
 */
export function parseMarkdownOutline(md: string, fallbackTitle = '导入笔记'): MindMapNode {
  const lines = md.replace(/\r\n/g, '\n').split('\n')
  const counter = { n: 0 }
  let rootTitle = fallbackTitle
  const items: Array<{ level: number; text: string }> = []

  for (const rawLine of lines) {
    const line = rawLine.replace(/\t/g, '  ')
    const trimmed = line.trim()
    if (!trimmed) continue

    const headingMatch = trimmed.match(/^(#{1,6})\s+(.+)$/)
    if (headingMatch) {
      const lvl = headingMatch[1]!.length
      const text = headingMatch[2]!.trim()
      if (lvl === 1 && rootTitle === fallbackTitle && items.length === 0) {
        rootTitle = text
      } else {
        items.push({ level: lvl, text })
      }
      continue
    }

    const listMatch = line.match(/^(\s*)(?:[-*+]|\d+\.)\s+(.+)$/)
    if (listMatch) {
      const indent = Math.floor((listMatch[1]?.length ?? 0) / 2)
      const text = listMatch[2]!.trim()
      items.push({ level: 3 + indent, text })
    }
  }

  const root: MindMapNode = {
    id: makeNodeId('md', counter.n++, rootTitle),
    label: rootTitle,
    kind: 'root',
    children: [],
  }

  const stack: Array<{ level: number; node: MindMapNode }> = [{ level: 0, node: root }]
  for (const item of items) {
    while (stack.length > 1 && stack[stack.length - 1]!.level >= item.level) {
      stack.pop()
    }
    const parent = stack[stack.length - 1]!.node
    const node: MindMapNode = {
      id: makeNodeId('md', counter.n++, item.text),
      label: item.text,
      kind: parent === root ? 'category' : 'point',
      children: [],
    }
    parent.children.push(node)
    stack.push({ level: item.level, node })
  }

  return root
}

/**
 * 将 MindMapNode 树渲染为结构化 Markdown 文本。
 */
export function mindMapToMarkdown(root: MindMapNode): string {
  const lines: string[] = [`# ${root.label}`, '']
  const walk = (nodes: MindMapNode[], depth: number) => {
    for (const n of nodes) {
      if (depth === 1) {
        lines.push(`## ${n.label}`)
      } else if (depth === 2) {
        lines.push(`### ${n.label}`)
      } else {
        const indent = '  '.repeat(Math.max(0, depth - 3))
        lines.push(`${indent}- ${n.label}`)
      }
      if (n.children.length > 0) walk(n.children, depth + 1)
      if (depth === 1) lines.push('')
    }
  }
  walk(root.children, 1)
  return lines.join('\n').trim()
}

function collectKeyPoints(root: MindMapNode, max = 10): string[] {
  const pts: string[] = []
  const walk = (nodes: MindMapNode[], prefix = '') => {
    for (const n of nodes) {
      if (pts.length >= max) return
      const label = prefix ? `${prefix}：${n.label}` : n.label
      if (n.children.length === 0 || prefix) {
        pts.push(label)
      } else {
        pts.push(`${n.label}（含 ${n.children.length} 个子项）`)
        walk(n.children.slice(0, 3), n.label)
      }
    }
  }
  walk(root.children)
  return pts.slice(0, max)
}

/**
 * 统一解析上传/粘贴的 .xmind、.mm 或 .md/.txt 文件。
 */
export function parseImportedNoteOrMindMap(input: {
  filename?: string
  contentText?: string
  contentBase64?: string
  title?: string
}): ParsedNoteImport {
  const filename = (input.filename || 'imported.md').trim()
  const ext = filename.toLowerCase().split('.').pop() || 'md'
  const baseName = filename.replace(/\.[^.]+$/, '').trim() || '导入笔记'
  const fallbackTitle = input.title?.trim() || baseName

  if (ext === 'xmind') {
    const buf = input.contentBase64
      ? Buffer.from(input.contentBase64, 'base64')
      : Buffer.from(input.contentText || '', 'utf8')
    const entry = extractZipEntry(buf, ['content.json', 'content.xml'])
    if (!entry) {
      throw new Error('无法解析 .xmind 文件：未找到 content.json 或 content.xml')
    }
    let mindmap: MindMapNode
    if (entry.name.toLowerCase().endsWith('.json')) {
      const sheets = JSON.parse(entry.data.toString('utf8')) as Array<{ rootTopic?: Record<string, unknown>; title?: string }>
      const firstSheet = Array.isArray(sheets) ? sheets[0] : undefined
      const rootTopic = firstSheet?.rootTopic
      if (!rootTopic) {
        throw new Error('.xmind content.json 缺少 rootTopic')
      }
      mindmap = convertXmindJsonTopic(rootTopic)
    } else {
      mindmap = parseXmindLegacyXml(entry.data.toString('utf8'), fallbackTitle)
    }
    const title = input.title?.trim() || mindmap.label || fallbackTitle
    mindmap.label = title
    const markdown = mindMapToMarkdown(mindmap)
    const keyPoints = collectKeyPoints(mindmap)
    const summary = `导入 XMind 思维导图《${title}》，包含 ${mindmap.children.length} 个核心分支：${mindmap.children.slice(0, 5).map(c => c.label).join('、')}。`
    return { title, format: 'xmind', mindmap, markdown, summary, keyPoints }
  }

  const rawText = input.contentBase64
    ? Buffer.from(input.contentBase64, 'base64').toString('utf8')
    : (input.contentText || '')

  if (ext === 'mm' || rawText.trimStart().startsWith('<map')) {
    const mindmap = parseFreemindXml(rawText, fallbackTitle)
    const title = input.title?.trim() || mindmap.label || fallbackTitle
    mindmap.label = title
    const markdown = mindMapToMarkdown(mindmap)
    const keyPoints = collectKeyPoints(mindmap)
    const summary = `导入 FreeMind 思维导图《${title}》，包含 ${mindmap.children.length} 个核心分支：${mindmap.children.slice(0, 5).map(c => c.label).join('、')}。`
    return { title, format: 'mm', mindmap, markdown, summary, keyPoints }
  }

  const mindmap = parseMarkdownOutline(rawText, fallbackTitle)
  const title = input.title?.trim() || mindmap.label || fallbackTitle
  mindmap.label = title
  const keyPoints = collectKeyPoints(mindmap)
  const plainSnippet = rawText.replace(/^#+\s+/gm, '').replace(/\s+/g, ' ').trim().slice(0, 180)
  const summary = plainSnippet || `导入笔记《${title}》。`
  return {
    title,
    format: 'markdown',
    mindmap,
    markdown: rawText.trim() || mindMapToMarkdown(mindmap),
    summary,
    keyPoints: keyPoints.length > 0 ? keyPoints : [summary],
  }
}
