const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const { setTimeout: sleep } = require('node:timers/promises')

const first = 'first.md'
const second = 'second.md'
const draft = 'restored draft'
const outside = 'external version\n'

async function until(check, message) {
  for (let i = 0; i < 80; i++) {
    if (await check()) return
    await sleep(50)
  }
  assert.fail(message)
}

if (process.versions.electron) {
  const { app, dialog, ipcMain } = require('electron')
  const dir = process.argv.find((arg) => arg.startsWith('--smoke-dir=')).slice('--smoke-dir='.length)
  const scenario = process.argv.find((arg) => arg.startsWith('--scenario=')).slice('--scenario='.length)
  const file = (name) => path.join(dir, name)
  const read = (name) => fs.readFile(file(name), 'utf8')
  const profile = file('profile')
  app.setPath('userData', profile)

  const originalHandle = ipcMain.handle.bind(ipcMain)
  const writeCalls = []
  let releaseWrite
  ipcMain.handle = (channel, listener) => {
    originalHandle(channel, async (...args) => {
      if (channel === 'fs:write') {
        writeCalls.push(args.slice(1, 3))
        if (scenario === 'write-conflict' && writeCalls.length === 1) {
          await fs.writeFile(file(first), outside)
        }
        if (scenario === 'crash') await new Promise(() => {})
        if (scenario === 'overlap' && writeCalls.length === 1) {
          await new Promise((resolve) => { releaseWrite = resolve })
        }
      }
      return listener(...args)
    })
  }
  if (scenario === 'restore') {
    dialog.showMessageBox = async () => ({ response: 0 })
    dialog.showSaveDialog = async () => ({ canceled: false, filePath: file('recovered.md') })
  }

  async function run(wc) {
    const js = (code) => wc.executeJavaScript(code)
    const send = (command) => wc.send('menu', command)
    const hasTab = (name, condition) => js(`[...document.querySelectorAll('.tab')].some((tab) => tab.title.endsWith(${JSON.stringify(name)}) && ${condition})`)
    const isCurrent = (name) => hasTab(name, "tab.classList.contains('on')")
    const isDirty = (name) => hasTab(name, "tab.querySelector('.close').textContent === '●'")
    const open = async (name) => {
      wc.send('open-path', file(name))
      await until(() => isCurrent(name), `opening ${name}`)
    }
    const switchTo = async (name) => {
      await js(`[...document.querySelectorAll('.tab')].find((tab) => tab.title.endsWith(${JSON.stringify(name)})).click()`)
      await until(() => isCurrent(name), `switching to ${name}`)
    }
    const sourceText = () => js("document.querySelector('#source').value")
    const edit = (text) => js(`(() => {
      const source = document.querySelector('#source')
      source.value = ${JSON.stringify(text)}
      source.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)

    if (scenario === 'restore') {
      await until(() => isCurrent(first), 'restoring crashed session')
      send('toggle-source')
      await until(async () => (await sourceText()).includes(draft), 'restored draft in editor')
      await edit(`${draft} edited again`)
      await sleep(1600)
      assert.equal(await read(first), outside)
      await js('(window.confirm = () => true, undefined)')
      send('save')
      await until(async () => (await read('recovered.md').catch(() => '')) === `${draft} edited again`, 'saving restored draft separately')
      assert.equal(await read(first), outside)
      return
    }

    await until(() => js("!!document.querySelector('.ProseMirror')"), 'editor startup')
    if (scenario === 'visual') {
      await open(first)
      await open(second)
      await switchTo(first)
      assert.equal(await js(`(() => {
        const editor = document.querySelector('.ProseMirror')
        editor.focus()
        const inserted = document.execCommand('insertText', false, 'visual edit ')
        const secondTab = [...document.querySelectorAll('.tab')].find((tab) => tab.title.endsWith(${JSON.stringify(second)}))
        secondTab.click()
        return inserted
      })()`), true)
      await until(() => isCurrent(second), 'switching after a visual edit')
      await until(async () => (await read(first)).includes('visual edit'), 'saving the visual edit before the editor callback')
      assert.equal(await read(second), 'second original\n')
      return
    }
    send('toggle-source')
    await until(() => js("!document.querySelector('#source').hidden"), 'source mode')
    await open(first)

    if (scenario === 'source-tab') {
      await js(`(() => {
        const source = document.querySelector('#source')
        source.setSelectionRange(0, 0)
        source.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', cancelable: true }))
      })()`)
      assert.equal(await sourceText(), '  first original\n')
      await until(async () => (await read(first)) === '  first original\n', 'saving Tab indentation without another edit')
      return
    }

    if (scenario === 'source-image') {
      await js(`(() => {
        const source = document.querySelector('#source')
        source.setSelectionRange(source.value.length, source.value.length)
        const clipboardData = new DataTransfer()
        clipboardData.items.add(new File([
          Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEUlEQVR4nGMQMQoQMQpggFAAD4YCWZ4BifoAAAAASUVORK5CYII='), c => c.charCodeAt(0))
        ], 'paste.png', { type: 'image/png' }))
        source.dispatchEvent(new ClipboardEvent('paste', { clipboardData, cancelable: true }))
      })()`)
      await until(async () => (await sourceText()).includes('![](assets/'), 'inserting the image in source mode')
      const text = await sourceText()
      const imagePath = /!\[\]\((assets\/[^)]+)\)/.exec(text)[1]
      assert.ok((await fs.stat(file(imagePath))).size > 0, 'the pasted image exists')
      await until(async () => (await read(first)) === text, 'saving pasted image Markdown without another edit')
      return
    }

    if (scenario === 'crash') {
      await edit(draft)
      const session = path.join(profile, 'session.json')
      await until(async () => (await fs.readFile(session, 'utf8').catch(() => '')).includes(draft), 'persisting recovery draft')
      assert.equal(await read(first), 'first original\n')
      return
    }

    if (scenario === 'write-error') {
      const rename = fs.rename
      fs.rename = async (from, to) => {
        if (to === file(first)) throw new Error('Simulated replacement failure')
        return rename(from, to)
      }
      await edit('retry me')
      send('save')
      await until(async () => ((await read(first)) === 'retry me') || await js("document.querySelector('#status-save').textContent.includes('失败')"), 'save failure shown')
      assert.equal(await read(first), 'first original\n')
      assert.equal(await sourceText(), 'retry me')
      assert.equal(await isDirty(first), true)
      fs.rename = rename
      send('save')
      await until(async () => (await read(first)) === 'retry me', 'manual retry')
      await until(async () => !(await isDirty(first)), 'saved marker cleared after retry')
      return
    }

    if (scenario === 'write-conflict') {
      await edit('draft before external write')
      await until(() => js("document.querySelector('#status-save').textContent.includes('外部')"), 'detecting the changed disk version at write time')
      assert.equal(await read(first), outside)
      assert.equal(await sourceText(), 'draft before external write')
      return
    }

    await open(second)
    await switchTo(first)

    if (scenario === 'debounce') {
      await edit('first edited')
      await switchTo(second)
      await edit('second edited')
      await until(async () => (await read(first)) === 'first edited', 'saving inactive first tab')
      await until(async () => (await read(second)) === 'second edited', 'saving second tab')
      return
    }

    if (scenario === 'external') {
      await edit('local draft')
      await fs.writeFile(file(first), outside)
      await switchTo(second)
      await sleep(1600)
      await switchTo(first)
      assert.equal(await read(first), outside)
      assert.equal(await sourceText(), 'local draft')
      assert.equal(await isDirty(first), true)
      assert.match(await js("document.querySelector('#status-save').textContent"), /外部/)
      await fs.writeFile(file(second), 'second external\n')
      await switchTo(second)
      await until(async () => (await sourceText()) === 'second external\n', 'reloading clean tab')
      return
    }

    assert.equal(scenario, 'overlap')
    await edit('older revision')
    await until(() => releaseWrite, 'first autosave starts')
    await edit('newest revision')
    send('save')
    await switchTo(second)
    await sleep(150)
    const writesWhileFirstPending = writeCalls.length
    releaseWrite()
    assert.equal(writesWhileFirstPending, 1, 'same-file writes run in order')
    await until(async () => (await read(first)) === 'newest revision', 'writing newest revision last')
    await until(async () => !(await isDirty(first)), 'only the saved tab is marked saved')
    assert.equal(await isDirty(second), false)
    assert.equal(await sourceText(), 'second original\n')
    assert.equal(await read(second), 'second original\n')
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

  async function fixture() {
    const dir = await fs.mkdtemp(path.join(tmpdir(), 'inkmd-save-test-'))
    await fs.writeFile(path.join(dir, first), 'first original\n')
    await fs.writeFile(path.join(dir, second), 'second original\n')
    return dir
  }

  function runElectron(scenario, dir) {
    return new Promise((resolve, reject) => {
      const args = [__filename, `--smoke-dir=${dir}`, `--scenario=${scenario}`]
      execFile(electron, args, { timeout: 20000, windowsHide: true }, (err, stdout, stderr) => {
        if (err) reject(new Error(`${scenario}: ${stderr || stdout || err.message}`))
        else resolve()
      })
    })
  }

  test('autosave follows the edited tab when switching before the timer fires', async () => runElectron('debounce', await fixture()))
  test('switching immediately after a visual editor change saves that draft', async () => runElectron('visual', await fixture()))
  test('Tab indentation in source mode triggers autosave', async () => runElectron('source-tab', await fixture()))
  test('pasting an image in source mode triggers autosave', async () => runElectron('source-image', await fixture()))
  test('manual save and autosave serialize overlapping writes to the same document', async () => runElectron('overlap', await fixture()))
  test('external changes pause autosave and clean tabs still reload', async () => runElectron('external', await fixture()))
  test('saving checks for an external change even after autosave has started', async () => runElectron('write-conflict', await fixture()))
  test('failed replacement preserves the original file and the editor draft', async () => runElectron('write-error', await fixture()))
  test('recovery preserves a draft and allows saving it separately from external edits', async () => {
    const dir = await fixture()
    await runElectron('crash', dir)
    await fs.writeFile(path.join(dir, first), outside)
    await runElectron('restore', dir)
  })
}
