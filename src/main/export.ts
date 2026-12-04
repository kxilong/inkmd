import { promises as fs } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, extname, isAbsolute, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import katex from 'katex'
import { Marked } from 'marked'
import { defaultTreeAdapter, parseFragment, serialize } from 'parse5'
import type { DefaultTreeAdapterTypes } from 'parse5'

const MIME: Record<string, string> = {
  '.png': 'image/png', '.apng': 'image/apng', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
  '.bmp': 'image/bmp', '.ico': 'image/x-icon', '.avif': 'image/avif'
}

// Single-dollar math follows the editor's whitespace and currency guard.
const inlineMath = /^(?:([$]{2,})(?!\$)([\s\S]+?)\1(?!\$)|\$(?![\s$])((?:\\[\s\S]|[^\\$])+?)(?<!\s)\$(?![\d$]))/
const blockMath = /^ {0,3}([$]{2,})[ \t]*\n([\s\S]*?)\n {0,3}\1[ \t]*(?:\n|$)/

function createMathMarkdown() {
  let hasFormula = false
  const formula = (text: string, displayMode = false) => {
    hasFormula = true
    return katex.renderToString(text, { displayMode, throwOnError: false, strict: 'ignore' })
  }
  const parser = new Marked({
    extensions: [
      {
        name: 'displayMath', level: 'block',
        start(src) { return src.search(/^ {0,3}[$]{2,}[ \t]*$/m) },
        tokenizer(src) {
          const match = blockMath.exec(src)
          if (match) return { type: 'displayMath', raw: match[0], text: match[2] }
        },
        renderer(token) { return formula(token.text, true) + '\n' }
      },
      {
        name: 'inlineMath', level: 'inline',
        start(src) { return src.indexOf('$') },
        tokenizer(src) {
          const match = inlineMath.exec(src)
          if (match) return { type: 'inlineMath', raw: match[0], text: match[2] ?? match[3] }
        },
        renderer(token) { return formula(token.text) }
      }
    ],
    renderer: {
      // Crepe uses this fence for formula blocks inserted from the menu.
      code(token) {
        if (token.lang?.trim().toLowerCase() === 'latex') return formula(token.text, true) + '\n'
        return false
      }
    }
  })
  return { parser, hasFormula: () => hasFormula }
}

let mathCss: string | undefined
async function embeddedMathCss() {
  if (mathCss) return mathCss
  const cssFile = createRequire(__filename).resolve('katex/dist/katex.min.css')
  const css = await fs.readFile(cssFile, 'utf8')
  const sources = await Promise.all([...css.matchAll(/src:url\((fonts\/[^)]+\.woff2)\)[^;}]+/g)].map(async match => {
    const font = await fs.readFile(join(dirname(cssFile), match[1]))
    return [match[0], 'src:url(data:font/woff2;base64,' + font.toString('base64') + ') format("woff2")'] as const
  }))
  mathCss = sources.reduce((style, [source, embedded]) => style.replace(source, embedded), css)
  return mathCss
}

function listImages(node: DefaultTreeAdapterTypes.Node, images: DefaultTreeAdapterTypes.Element[] = []) {
  if (defaultTreeAdapter.isElementNode(node) && (node.tagName === 'img' ||
      (node.tagName === 'source' && node.parentNode && defaultTreeAdapter.isElementNode(node.parentNode) && node.parentNode.tagName === 'picture'))) {
    images.push(node)
  }
  if ('childNodes' in node) for (const child of node.childNodes) listImages(child, images)
  return images
}

async function embedSrcset(value: string, embed: (src: string) => Promise<string>) {
  const candidates: string[] = []
  let remaining = value
  for (;;) {
    // A URL can contain commas (e.g. a data URL). Only trailing commas
    // or commas following descriptors separate candidates.
    const match = /^[,\s]*([^,\s]\S*)/.exec(remaining)
    if (!match) return candidates.join(', ')
    remaining = remaining.slice(match[0].length)
    const url = match[1].replace(/,+$/, '')
    const data = await embed(url)
    if (url !== match[1]) {
      candidates.push(data)
      continue
    }
    const comma = remaining.indexOf(',')
    const descriptor = (comma < 0 ? remaining : remaining.slice(0, comma)).trim()
    candidates.push(descriptor ? data + ' ' + descriptor : data)
    remaining = comma < 0 ? '' : remaining.slice(comma + 1)
  }
}

async function embedImages(body: string, docPath: string | null) {
  const fragment = parseFragment(body)
  const cache = new Map<string, Promise<string | null>>()
  let missing = 0
  async function embed(src: string) {
    if (!src || /^(?:https?:|data:|\/\/)/i.test(src)) return src
    try {
      let url: URL | null
      if (isAbsolute(src)) {
        // Marked URL-encodes Markdown image destinations, including drive paths.
        let file = src
        try { file = decodeURIComponent(file) } catch { /* a literal percent sign */ }
        url = pathToFileURL(file)
      } else {
        url = /^file:/i.test(src) ? new URL(src)
          : docPath ? new URL(src, pathToFileURL(docPath)) : null
      }
      if (url && url.protocol !== 'file:') return src
      if (url) {
        const file = fileURLToPath(url)
        const mime = MIME[extname(file).toLowerCase()]
        let pending = cache.get(file)
        if (!pending) {
          pending = mime
            ? fs.readFile(file).then(buffer => 'data:' + mime + ';base64,' + buffer.toString('base64'), () => null)
            : Promise.resolve(null)
          cache.set(file, pending)
        }
        const data = await pending
        if (data) return data
      }
    } catch {
      // A malformed local reference should not prevent the document from exporting.
    }
    missing++
    return src
  }
  for (const img of listImages(fragment)) {
    const src = img.attrs.find(attr => attr.name === 'src')
    const srcset = img.attrs.find(attr => attr.name === 'srcset')
    if (src) src.value = await embed(src.value)
    if (srcset) srcset.value = await embedSrcset(srcset.value, embed)
    img.attrs = img.attrs.filter(attr => attr.name !== 'loading')
  }
  return { body: serialize(fragment), missing }
}

const escapeTitle = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

export async function makeExportHtml(markdown: string, title: string, docPath: string | null) {
  const { parser, hasFormula } = createMathMarkdown()
  const { body, missing } = await embedImages(parser.parse(markdown, { async: false }), docPath)
  const mathStyle = hasFormula() ? await embeddedMathCss() : ''
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${escapeTitle(title)}</title>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: https: http:; style-src 'unsafe-inline'; font-src data:; base-uri 'none'; form-action 'none'">
<style>
body{max-width:860px;margin:40px auto;padding:0 24px;font:16px/1.75 'Segoe UI','Microsoft YaHei',sans-serif;color:#222}
h1,h2{border-bottom:1px solid #eee;padding-bottom:.3em}
pre{background:#f6f8fa;padding:14px;border-radius:6px;overflow:auto}
code{font-family:Consolas,'Cascadia Code',monospace;font-size:.9em}
:not(pre)>code{background:#f0f0f0;padding:2px 5px;border-radius:4px}
blockquote{margin:0;padding:0 1em;color:#666;border-left:4px solid #ddd}
table{border-collapse:collapse}th,td{border:1px solid #ddd;padding:6px 12px}
img{max-width:100%}
${mathStyle}
.katex-display{overflow-x:auto;overflow-y:hidden}
@media print{body{margin:0}pre{white-space:pre-wrap}.katex-display{break-inside:avoid}}
</style></head><body>${body}</body></html>`
  return { html, missing }
}
