import assert from 'node:assert/strict'
import { mkdtemp, mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { createPackage } from '@electron/asar'
import { openStore } from '../server/store.mjs'
import { updateSeat } from '../server/office.mjs'
import { applyToolboxAssignments, createToolboxCatalogSync, toolboxChatProjects } from '../server/toolbox-catalog.mjs'
import { syncLocal, withChatLinks } from '../server/chats.mjs'

test('安装包更新后动态读取项目和负责人，保留独立项目及工具历史编号', async (t) => {
  const folder = await mkdtemp(path.join(tmpdir(), 'stackpilot-toolbox-'))
  const store = openStore(':memory:', true)
  t.after(async () => {
    store.db.close()
    await rm(folder, { recursive: true, force: true })
  })
  const source = path.join(folder, 'source')
  await mkdir(path.join(source, 'app'), { recursive: true })
  await mkdir(path.join(source, 'integration'), { recursive: true })
  const toolFolder = path.join(folder, 'independent-soutu')
  await mkdir(toolFolder)
  await writeFile(path.join(source, 'integration', 'tools.json'), JSON.stringify({
    schemaVersion: 1, tools: { 'taobao-soutu': { source: '../independent-soutu' } },
  }))
  store.exec("INSERT INTO meta(key,value) VALUES('toolbox-source-root',?)", source)
  store.exec("UPDATE apps SET folder=? WHERE id='ORDER-SYNC'", folder)
  const archive = path.join(folder, 'app.asar')
  async function install(tools, format = 'template') {
    const catalog = format === 'overview' ? `
      <section id="home"><div class="owner-groups">
        <div class="owner-group" data-owner="小林">
        ${tools.map(([key, , name]) => `<article aria-labelledby="tool-${key}">
          <h3 id="tool-${key}">${name}</h3><p>项目用途</p>
          <footer><button data-view="${key}">进入工具</button></footer>
        </article>`).join('')}
        </div>
      </div></section>
    ` : `
      <template id="tool-catalog">
      ${tools.map(([key, owner, name]) => `<button
        data-view="${key}" data-purpose="项目用途" data-owner="${owner}">${name}</button>`).join('')}
      </template>
    `
    await writeFile(path.join(source, 'app', 'index.html'), `<button data-view="other">其他菜单</button>${catalog}`)
    const next = archive + '.next'
    await createPackage(source, next)
    await rename(next, archive)
  }
  const check = createToolboxCatalogSync(store, async () => ({ archive, version: 'v0.4.47' }))
  function read() {
    const snapshot = store.snapshot()
    applyToolboxAssignments(store, snapshot)
    return snapshot
  }
  const keys = (snapshot, name) => snapshot.officeSeats.find((seat) => seat.name === name).appIds
  updateSeat(store, 'A1', { name: '三公', revision: 0, appIds: ['ZSZ-TAOBAO', 'ORDER-SYNC'] })
  updateSeat(store, 'A2', { name: '小谭', revision: 0, appIds: ['ZSZ-TAOBAO'] })
  updateSeat(store, 'A3', { name: '小林', revision: 0, appIds: [] })

  await install([['taobao', '谭', '淘宝素材上传'], ['taobao-stock', '三公', '自动库存填写']])
  assert.equal(await check(), true)
  assert.equal(await check(), false)
  assert.deepEqual(keys(read(), '三公'), ['ORDER-SYNC', 'ZSZ-STOCK'])
  assert.deepEqual(keys(read(), '小谭'), ['ZSZ-TAOBAO'])

  await install([['taobao', '小林', '淘宝 &amp; 素材'], ['taobao-soutu', '小林', '千牛搜推素材']], 'overview')
  assert.equal(await check(), true)
  const after = read()
  assert.deepEqual(keys(after, '三公'), ['ORDER-SYNC'])
  assert.deepEqual(keys(after, '小谭'), [])
  assert.deepEqual(keys(after, '小林'), ['ZSZ-TAOBAO', 'ZSZ-TAOBAO-SOUTU'])
  assert.equal(after.apps.find((app) => app.id === 'ZSZ-TAOBAO').name, '淘宝 & 素材')
  assert.equal(after.apps.find((app) => app.id === 'ZSZ-STOCK').lifecycle, 'archived')
  assert.equal(after.apps.find((app) => app.id === 'ZSZ-TAOBAO-SOUTU').folder, toolFolder)

  const originalHome = process.env.STACKPILOT_CODEX_HOME
  process.env.STACKPILOT_CODEX_HOME = folder
  t.after(() => {
    if (originalHome === undefined) delete process.env.STACKPILOT_CODEX_HOME
    else process.env.STACKPILOT_CODEX_HOME = originalHome
  })
  const index = new DatabaseSync(path.join(folder, 'state_5.sqlite'))
  index.exec('CREATE TABLE threads(id TEXT,title TEXT,cwd TEXT,source TEXT,updated_at INTEGER)')
  const insertThread = index.prepare("INSERT INTO threads VALUES(?,?,?,'vscode',1)")
  insertThread.run('4d301db6-7a28-4b39-99eb-a41980cff53c', '新工具对话', toolFolder)
  insertThread.run('c0980965-c7a6-4f43-8c40-4ead83482112', '其他项目对话', folder)
  index.close()
  assert.equal(syncLocal(store, assert.fail, toolboxChatProjects(store)).added, 1)
  assert.equal(syncLocal(store, assert.fail, toolboxChatProjects(store)).added, 0)
  assert.deepEqual(withChatLinks(store, {}).chatLinks.map(({ appId, title }) => [appId, title]), [
    ['ZSZ-TAOBAO-SOUTU', '新工具对话'],
  ])

  await install([])
  await assert.rejects(check(), /找不到已安装工具箱的项目清单/)
  assert.deepEqual(keys(read(), '小林'), ['ZSZ-TAOBAO', 'ZSZ-TAOBAO-SOUTU'])
})
