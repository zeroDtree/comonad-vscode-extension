// SPDX-License-Identifier: AGPL-3.0-only
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

// Keep the public URLs from the final release even if the old guides are removed.
const pages = [
  'index', 'development',
  'guide/audit', 'guide/chat', 'guide/checkpoints', 'guide/context',
  'guide/extend', 'guide/graphs', 'guide/models', 'guide/orchestration',
  'guide/remote', 'guide/safety', 'guide/skills',
  'reference/commands', 'reference/settings', 'reference/tools',
]
const output = join(import.meta.dirname, 'redirects/dist')
for (const prefix of ['', 'zh/']) {
  const lang = prefix ? 'zh-CN' : 'en'
  const text = prefix ? '打开新版 Comonad 文档' : 'Open the new Comonad documentation'
  for (const page of pages) {
    const name = page + '.html'
    const file = join(output, prefix, name)
    const url = 'https://blog.zerodtree.com/comonad/' + prefix + (page === 'index' ? '' : name)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8">
<title>${text}</title>
<link rel="canonical" href="${url}">
<script>location.replace("${url}" + location.search + location.hash)</script>
<noscript><meta http-equiv="refresh" content="0;url=${url}"></noscript>
</head>
<body><a href="${url}">${text}</a></body>
</html>
`)
  }
}
copyFileSync(join(import.meta.dirname, 'public/icon.png'), join(output, 'icon.png'))
