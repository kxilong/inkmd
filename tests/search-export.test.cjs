const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const { setTimeout: sleep } = require('node:timers/promises')

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEUlEQVR4nGMQMQoQMQpggFAAD4YCWZ4BifoAAAAASUVORK5CYII=', 'base64')
const markdown = "# 报告\n\n![示例](图片%20%231.png)\n\n<img alt='原始 HTML 图片' src='图片%20%231.png' loading='lazy'>\n\n<picture><source srcset='图片%20%231.png 1x, 图片%20%231.png 2x'><img src='图片%20%231.png' alt='响应式图片'></picture>\n\nFormula $x^2 + 1$ and price $5 or $10.\n\nMultiline $x +\ny$.\n\n$$\n\\frac{a}{b}\n$$\n\n字面量 `$x$`\n\n```txt\n$$ not a formula $$\n```\n\n```LaTeX\n\\sqrt{y}\n```\n"

async function until(check, message) {
  for (let i = 0; i < 100; i++) {
    if (await check()) return
    await sleep(50)
  }
  assert.fail(message)
}

if (process.versions.electron) {
  const { app, BrowserWindow, dialog, Menu, shell } = require('electron')
  const dir = process.argv.find(arg => arg.startsWith('--fixture=')).slice('--fixture='.length)
  const scenario = process.argv.at(-1)
  const docs = path.join(dir, '文稿')
  const htmlPath = path.join(dir, '分享', '报告.html')
  const pdfPath = path.join(dir, '分享', '报告.pdf')
  app.setPath('userData', path.join(dir, 'profile'))
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [docs] })
  dialog.showSaveDialog = async (_win, options) => ({
    canceled: false, filePath: options.filters[0].extensions[0] === 'pdf' ? pdfPath : htmlPath
  })
  shell.showItemInFolder = () => {}

  async function run(wc) {
    const js = code => wc.executeJavaScript(code)
    const click = selector => js('document.querySelector(' + JSON.stringify(selector) + ').click()')
    const send = command => wc.send('menu', command)
    const setInput = (selector, value) => js(`(() => {
      const input = document.querySelector(${JSON.stringify(selector)})
      input.value = ${JSON.stringify(value)}
      input.dispatchEvent(new Event('input'))
    })()`)
    await until(() => js("!!document.querySelector('.ProseMirror')"), 'editor startup')
    if (scenario === 'app-name') {
      assert.match(BrowserWindow.fromWebContents(wc).getTitle(), / - Inkmd$/)
      assert.ok(Menu.getApplicationMenu().items.some(item =>
        item.submenu?.items.some(entry => entry.label === `关于 Inkmd v${app.getVersion()}`)))
      return
    }
    if (scenario === 'editor-scroll') {
      const scrollRange = selector => js(`(() => {
        const element = document.querySelector(${JSON.stringify(selector)})
        return element.scrollHeight - element.clientHeight
      })()`)
      await click('[data-panel=outline]')
      assert.equal(await scrollRange('#main'), 0, 'blank visual editor has no scroll range')
      assert.equal(await js("getComputedStyle(document.querySelector('#source')).display"), 'none', 'inactive source editor is out of the layout')

      await click('#btn-source')
      assert.equal(await scrollRange('#main'), 0, 'blank source mode has no outer scroll range')
      assert.equal(await scrollRange('#source'), 0, 'blank source mode has no inner scroll range')
      await click('#btn-source')
      await until(() => js("!!document.querySelector('.ProseMirror')"), 'return to visual mode')

      wc.send('open-path', path.join(docs, '首页.md'))
      await until(() => js("document.querySelector('.ProseMirror')?.textContent.includes('目录目标')"), 'open short document')
      assert.equal(await scrollRange('#main'), 0, 'short visual document also fits without scrolling')

      wc.send('open-path', path.join(docs, '目录.md'))
      await until(() => js("!!document.querySelector('.ProseMirror h2')"), 'open long document')
      assert.ok(await scrollRange('#main') > 0, 'long visual document can scroll')
      await click('#btn-source')
      assert.equal(await scrollRange('#main'), 0, 'long source document does not create a second scrollbar')
      assert.ok(await scrollRange('#source') > 0, 'long source document can scroll')
      return
    }
    if (scenario.startsWith('find-')) {
      wc.send('open-path', path.join(docs, '查找.md'))
      const visible = () => js("document.querySelector('.ProseMirror')?.textContent")
      await until(async () => (await visible())?.includes('İABC banana'), 'open find fixture')
      const sourceMode = scenario !== 'find-visual'
      const source = () => js("document.querySelector('#source').value")
      if (sourceMode) {
        send('toggle-source')
        await until(() => js("!document.querySelector('#source').hidden"), 'source mode')
      }
      send('replace')
      await until(() => js("!document.querySelector('#replace-row').hidden"), 'replace panel')
      const setFind = (query, replacement) => js(`(() => {
        const input = document.querySelector('#find-input')
        input.value = ${JSON.stringify(query)}
        input.dispatchEvent(new Event('input'))
        document.querySelector('#replace-input').value = ${JSON.stringify(replacement)}
      })()`)
      if (scenario === 'find-unicode') {
        await setFind('abc', 'XYZ')
        await click('#replace-one')
        assert.match(await source(), /^İXYZ banana/)
      } else if (scenario === 'find-overlap') {
        await setFind('ana', 'X')
        await click('#replace-all')
        assert.match(await source(), /^İABC bXna/)
        assert.equal(await js("document.querySelector('#find-count').textContent"), '已替换 1 处')
      } else {
        await setFind('ABC', 'XYZ')
        await click('#replace-one')
        assert.match(await visible(), /^İXYZ banana/, 'Unicode offsets in the visual editor')
        await setFind('甲目标乙', '替换完成')
        await click('#replace-all')
        assert.match(await visible(), /替换完成/, 'match spanning bold text')
        assert.doesNotMatch(await visible(), /甲目标乙$/, 'the full match was replaced')
      }
      return
    }
    if (scenario === 'sidebar-search') {
      const fileNames = () => js("[...document.querySelectorAll('#tree .node.file')].filter(row => row.getClientRects().length).map(row => row.textContent)")
      const headings = () => js("[...document.querySelectorAll('#outline .heading')].map(row => row.textContent)")
      const visible = selector => js(`!!document.querySelector(${JSON.stringify(selector)})?.getClientRects().length`)
      const escapeSearch = selector => js(`document.querySelector(${JSON.stringify(selector)}).dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`)
      assert.deepEqual(await js("[...document.querySelectorAll('#side-tabs [data-panel]')].map(button => button.textContent)"), ['文件', '大纲'])
      assert.equal(await visible('#folder-search-form'), false, 'file search stays hidden at startup')
      assert.equal(await visible('#btn-side-search'), false, 'no search button without a folder')
      await click('[data-panel=outline]')
      assert.equal(await visible('#outline-search'), false, 'no search field without headings')
      assert.equal(await visible('#btn-side-search'), false, 'no search button without headings')
      assert.equal(await js("document.querySelector('#folder-search-mode').value"), 'name', 'name search is the default')
      await click('#btn-open-folder')
      await until(() => js("document.querySelector('#filebar-name').textContent === '文稿'"), 'open test folder')
      const originalFiles = await fileNames()
      assert.ok(!originalFiles.includes('回顾.markdown'), 'nested folder starts collapsed')
      assert.equal(await visible('#folder-search-form'), false, 'the folder opens in browse mode')
      await click('#btn-side-search')
      assert.equal(await visible('#folder-search-form'), true)
      assert.equal(await js('document.activeElement.id'), 'folder-search-input')
      await setInput('#folder-search-input', ' MARKDOWN ')
      assert.deepEqual(await fileNames(), ['回顾.markdown'], 'name matching reveals collapsed ancestors')
      await click('#tree .node.file')
      await until(() => js("document.querySelector('.tab.on').textContent.includes('回顾.markdown')"), 'open a filtered file')
      await setInput('#folder-search-input', '目录目标')
      assert.deepEqual(await fileNames(), [])
      assert.match(await js("document.querySelector('#tree').textContent"), /没有匹配/)
      await escapeSearch('#folder-search-input')
      assert.equal(await visible('#folder-search-form'), false)
      assert.deepEqual(await fileNames(), originalFiles, 'closing restores the original tree and expansion state')

      wc.send('open-path', path.join(docs, '目录.md'))
      await until(() => js("document.querySelector('.ProseMirror h2')?.textContent === 'Release 记录'"), 'open headings fixture')
      await click('[data-panel=outline]')
      assert.deepEqual(await headings(), ['项目总览', 'Release 记录'])
      assert.equal(await visible('#outline-search'), false, 'headings open in browse mode')
      await click('#btn-side-search')
      assert.equal(await visible('#outline-search'), true)
      assert.equal(await js('document.activeElement.id'), 'outline-search-input')
      await setInput('#outline-search-input', ' release ')
      assert.deepEqual(await headings(), ['Release 记录'])
      await click('#outline .heading')
      await until(() => js("document.querySelector('#main').scrollTop > 0"), 'jump to the heading in the visual editor')
      await setInput('#outline-search-input', '不存在')
      assert.match(await js("document.querySelector('#outline').textContent"), /没有匹配/)
      await setInput('#outline-search-input', '')
      assert.deepEqual(await headings(), ['项目总览', 'Release 记录'])
      send('toggle-source')
      await until(() => js("!document.querySelector('#source').hidden"), 'source mode')
      await setInput('#outline-search-input', '记录')
      assert.deepEqual(await headings(), ['Release 记录'])
      await click('#outline .heading')
      assert.ok(await js("document.querySelector('#source').value.slice(document.querySelector('#source').selectionStart).startsWith('## Release 记录')"))
      await click('#btn-side-search')
      assert.equal(await visible('#outline-search'), false)
      assert.deepEqual(await headings(), ['项目总览', 'Release 记录'], 'closing restores all headings')

      send('toggle-sidebar')
      await until(() => js("document.body.classList.contains('no-sidebar')"), 'sidebar is hidden')
      const searchShortcut = Menu.getApplicationMenu().items
        .flatMap(item => item.submenu?.items ?? [])
        .find(item => item.accelerator === 'CmdOrCtrl+Shift+F')
      assert.ok(searchShortcut, 'directory search keeps its shortcut')
      searchShortcut.click(searchShortcut, BrowserWindow.fromWebContents(wc))
      await until(() => js("document.querySelector('#folder-search-mode').value === 'content' && document.activeElement.id === 'folder-search-input'"), 'search shortcut opens and focuses File content search')
      assert.equal(await js("document.querySelector('#side-tabs .on').textContent"), '文件')
      assert.equal(await js("document.body.classList.contains('no-sidebar')"), false)
      assert.equal(await visible('#folder-search-form'), true)
      await click('#btn-side-search')
      assert.equal(await visible('#folder-search-form'), false)
      assert.deepEqual(await fileNames(), originalFiles, 'closing content search restores the tree')
      await click('#btn-side-search')
      assert.equal(await js("document.querySelector('#folder-search-mode').value"), 'name', 'the regular button opens filename search')
      return
    }
    if (scenario === 'search') {
      await click('#btn-open-folder')
      await until(() => js("document.querySelector('#filebar-name').textContent === '文稿'"), 'open test folder')
      await click('#btn-side-search')
      await js("(() => { const mode = document.querySelector('#folder-search-mode'); mode.value = 'content'; mode.dispatchEvent(new Event('change')) })()")
      assert.ok(await js("document.querySelector('#folder-search-status').getClientRects().length > 0"), 'content search is visible inside Files')
      await js("document.querySelector('#folder-search-input').value = '目标'; document.querySelector('#folder-search-form').requestSubmit()")
      const results = () => js("[...document.querySelectorAll('#folder-search-results button')].map(b => b.textContent)")
      await until(async () => (await results()).length === 6, 'six hits in Markdown files only')
      assert.ok((await results()).some(text => /笔记.*回顾\.markdown.*第 3 行.*甲目标乙 __目标/.test(text)))
      const items = "[...document.querySelectorAll('#folder-search-results button')].filter(b => b.textContent.includes('回顾.markdown'))"
      const pos = () => js("document.querySelector('#source').selectionStart")
      const source = () => js("document.querySelector('#source').value")
      const highlighted = () => js(`(() => {
        const range = [...(CSS.highlights.get('inkmd-folder-hit') ?? [])][0]
        return range && [range.toString(), range.startContainer.nodeType === 3
          ? range.startContainer.parentElement.tagName : range.startContainer.tagName,
          range.startOffset, document.querySelector('#source').hidden]
      })()`)
      await js(items + '[0].click()')
      await until(async () => (await highlighted())?.join() === '目标,P,3,true', 'highlight the first hit in visual mode')
      await js(items + '[1].click()')
      await until(async () => (await highlighted())?.join() === '目标,STRONG,0,true', 'highlight the second, bold hit in the same file')
      await js(items + '[2].click()')
      await until(async () => (await highlighted())?.join() === '目标,A,0,true', 'highlight the visible link text')
      assert.ok(await js("document.querySelector('#main').scrollTop > 0"), 'scroll to a hit below the initial viewport')
      await js(items + '[3].click()')
      await until(async () => await js("!document.querySelector('#source').hidden") && (await pos()) === (await source()).lastIndexOf('目标'), 'a link address falls back to the exact source occurrence')
      assert.equal(await js("document.querySelector('#source').selectionEnd"), (await pos()) + 2)
      assert.equal(await js("document.querySelector('.tab.on .close').textContent === '●'"), false, 'jumping between modes does not mark the file as edited')
      send('toggle-source')
      await until(() => js("document.querySelector('#source').hidden && document.querySelector('.ProseMirror')?.textContent.includes('İABC.*')"), 'return to visual mode')
      assert.equal(await js("document.querySelector('.tab.on .close').textContent === '●'"), false, 'returning to visual mode leaves the file clean')
      await js("document.querySelector('#folder-search-input').value = '__'; document.querySelector('#folder-search-form').requestSubmit()")
      await until(async () => (await results()).length === 2, 'find both Markdown delimiters')
      await click('#folder-search-results button')
      await until(async () => await js("!document.querySelector('#source').hidden") && (await pos()) === (await source()).indexOf('__'), 'a formatting marker falls back to the original source')
      assert.match(await source(), /__目标__/)
      await js("document.querySelector('#folder-search-input').value = 'abc.*'; document.querySelector('#folder-search-form').requestSubmit()")
      await until(async () => (await results()).length === 1, 'case-insensitive literal search')
      assert.match((await results())[0], /İABC\.\*/)
      await js("document.querySelector('#folder-search-results button').click()")
      await until(async () => (await source()).includes('İABC.*') && (await pos()) === (await source()).indexOf('ABC.*'), 'Unicode case folding keeps offsets')
      const original = await source()
      const draft = '未保存的编辑\n' + original
      const setSource = text => js(`(() => {
        const source = document.querySelector('#source')
        source.value = ${JSON.stringify(text)}
        source.dispatchEvent(new Event('input'))
      })()`)
      await setSource(draft)
      await click('#folder-search-results button')
      await until(() => js("document.querySelector('#folder-search-status').textContent.includes('编辑稿已变化')"), 'stale results preserve a changed draft')
      assert.equal(await source(), draft)
      await setSource(original)
      const docPath = path.join(docs, '笔记', '回顾.markdown')
      await fs.appendFile(docPath, '新增无关内容\n')
      await js("document.querySelector('#folder-search-results button').click()")
      await until(() => js("document.querySelector('#folder-search-status').textContent.includes('文件内容已变化')"), 'stale search result prompts a fresh search')
      await setInput('#folder-search-input', '')
      assert.deepEqual(await results(), [], 'clearing the content query clears stale hits')
      return
    }

    send('toggle-source')
    await until(() => js("!document.querySelector('#source').hidden"), 'source mode')
    wc.send('open-path', path.join(docs, '报告.md'))
    await until(() => js("document.querySelector('#source').value.includes('# 报告')"), 'open export document')
    send('export-html')
    await until(async () => (await fs.readFile(htmlPath, 'utf8').catch(() => '')).includes('</html>'), 'HTML export')
    const html = await fs.readFile(htmlPath, 'utf8')
    assert.equal((html.match(/src="data:image\/png;base64,/g) ?? []).length, 4, 'relative and absolute Markdown images and raw HTML images are embedded')
    assert.ok(/<source srcset="data:image\/png;base64,[^"]+ 1x, data:image\/png;base64,[^"]+ 2x"/.test(html), 'responsive local sources are embedded')
    assert.match(html, /<code>\$x\$<\/code>/)
    assert.match(html, /\$\$ not a formula \$\$/)
    assert.match(html, /price \$5 or \$10/)
    assert.equal((html.match(/class="katex"/g) ?? []).length, 4)
    assert.match(html, /class="katex-display"/)

    const viewer = new BrowserWindow({ show: false })
    await viewer.loadFile(htmlPath)
    const offline = await viewer.webContents.executeJavaScript('(async () => {' +
      'const images = [...document.images]; ' +
      'await Promise.all([document.fonts.ready, ...images.map(img => img.decode())]); ' +
      'return [images.every(img => img.naturalWidth > 0 && img.currentSrc.startsWith("data:")), ' +
      'document.fonts.check("16px KaTeX_Main"), ' +
      'performance.getEntriesByType("resource").every(entry => entry.name.startsWith("data:"))]; })()')
    assert.deepEqual(offline, [true, true, true], 'export opens offline with its image and formula fonts')
    viewer.destroy()

    send('export-pdf')
    await until(async () => (await fs.readFile(pdfPath).catch(() => Buffer.alloc(0))).includes('%%EOF'), 'PDF export')
    const pdf = (await fs.readFile(pdfPath)).toString('latin1')
    assert.match(pdf, /^%PDF-/)
    assert.match(pdf, /\/Subtype\s*\/Image/, 'PDF contains an image')
    assert.match(pdf, /\/FontName\s*\/\S*KaTeX/, 'PDF embeds rendered formula fonts')
  }

  app.once('browser-window-created', (_event, win) => {
    win.on('show', () => win.hide())
    win.webContents.once('did-finish-load', () => {
      run(win.webContents).then(() => app.exit(0), (err) => {
        console.error(err)
        app.exit(1)
      })
    })
  })
  require('../out/main/index.js')
} else {
  const { execFile } = require('node:child_process')
  const { tmpdir } = require('node:os')
  const test = require('node:test')
  const electron = require('electron')

  async function runElectron(scenario) {
    const dir = await fs.mkdtemp(path.join(tmpdir(), 'inkmd-features-'))
    const docs = path.join(dir, '文稿')
    await fs.mkdir(path.join(docs, '笔记'), { recursive: true })
    await fs.mkdir(path.join(docs, '.hidden'))
    await fs.mkdir(path.join(dir, '分享'))
    await Promise.all([
      fs.writeFile(path.join(docs, '笔记', '回顾.markdown'), '\r\n# 回顾\r\n📝甲目标乙 __目标__\r\nİABC.*\r\n\r\n' + '间隔段落\r\n\r\n'.repeat(60) + '[目标](https://example.com/目标)\r\n'),
      fs.writeFile(path.join(docs, '查找.md'), 'İABC banana\n\n甲**目标**乙\n'),
      fs.writeFile(path.join(docs, '目录.md'), '# 项目总览\n\n' + '间隔段落\n\n'.repeat(60) + '## Release 记录\n\n章节内容\n'),
      fs.writeFile(path.join(docs, '首页.md'), '目录目标\nabcxyz'),
      fs.writeFile(path.join(docs, '.hidden', 'ignore.md'), '隐藏目标'),
      fs.writeFile(path.join(docs, '普通.txt'), '忽略目标'),
      fs.writeFile(path.join(docs, '报告.md'), markdown + '\n![绝对路径](' +
        encodeURI(path.join(docs, '图片 #1.png').replace(/\\/g, '/')).replace(/#/g, '%23') + ')\n'),
      fs.writeFile(path.join(docs, '图片 #1.png'), png)
    ])
    await new Promise((resolve, reject) => {
      execFile(electron, [__filename, '--fixture=' + dir, scenario], { timeout: 30000, windowsHide: true }, (err, stdout, stderr) => {
        if (err) reject(new Error(scenario + ': ' + (stderr || stdout || err.message)))
        else resolve()
      })
    })
  }

  test('Windows title and About menu use the Inkmd display name', () => runElectron('app-name'))
  test('the active editor shows a scrollbar only when the document needs it', () => runElectron('editor-scroll'))
  test('source replace keeps offsets after Unicode letters', () => runElectron('find-unicode'))
  test('replace all uses non-overlapping matches', () => runElectron('find-overlap'))
  test('visual replace handles Unicode and matches across inline formatting', () => runElectron('find-visual'))
  test('sidebar filters filenames and headings and opens content search from its shortcut', () => runElectron('sidebar-search'))
  test('folder search previews Markdown hits and jumps to their exact occurrences', () => runElectron('search'))
  test('HTML and PDF render formulas and keep local images with the export', () => runElectron('export'))
}
