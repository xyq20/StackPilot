import { readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import { extractFile, statFile, uncache } from '@electron/asar'
import { parse } from 'parse5'
import { toolboxId } from './projects.mjs'
import { findInstalledToolbox } from './toolbox-version.mjs'

const syncedKey = 'installed-toolbox-catalog'
const catalogFile = 'app/index.html'
const existingIds = new Map([
  ['taobao-stock', 'ZSZ-STOCK'],
  ['taobao-reminders', 'ZSZ-REMINDER'],
])
const ownerAliases = new Map([['谭', '小谭']])

function* descendants(node) {
  yield node
  for (const child of node.childNodes ?? []) yield* descendants(child)
}

const attribute = (node, key) => node.attrs?.find((entry) => entry.name === key)?.value
const nodeText = (node) => [...descendants(node ?? {})].map(({ value }) => value ?? '').join('').trim()
const personName = (name) => name.normalize('NFKC').trim()

function* catalogEntries(nodes) {
  const template = nodes.find((node) => node.tagName === 'template' && attribute(node, 'id') === 'tool-catalog')
  if (template) {
    for (const button of descendants(template.content)) {
      if (button.tagName === 'button') {
        yield {
          key: attribute(button, 'data-view'),
          owner: attribute(button, 'data-owner')?.trim(),
          name: nodeText(button),
          description: attribute(button, 'data-purpose')?.trim() ?? '',
        }
      }
    }
    return
  }

  const overview = nodes.find((node) => node.tagName === 'section' && attribute(node, 'id') === 'home')
  for (const group of descendants(overview ?? {})) {
    if (!attribute(group, 'class')?.split(/\s+/).includes('owner-group')) continue
    const owner = attribute(group, 'data-owner')?.trim()
    for (const article of descendants(group)) {
      if (article.tagName !== 'article') continue
      const children = [...descendants(article)]
      const headingId = attribute(article, 'aria-labelledby')
      const heading = children.find((node) => headingId && attribute(node, 'id') === headingId)
      const button = children.find((node) => node.tagName === 'button' && attribute(node, 'data-view'))
      yield {
        key: button && attribute(button, 'data-view'),
        owner,
        name: nodeText(heading),
        description: nodeText(children.find((node) => node.tagName === 'p')),
      }
    }
  }
}

export function parseToolboxCatalog(html) {
  const tools = new Map()
  for (const { key, owner, name, description } of catalogEntries([...descendants(parse(html))])) {
    if (!key || !/^[a-z][a-z0-9-]{0,63}$/.test(key) || !owner || !name)
      throw Error('工具箱清单包含无效的项目、名称或负责人')
    const appId = existingIds.get(key) ?? 'ZSZ-' + key.toUpperCase()
    if (appId === toolboxId || tools.has(appId)) throw Error('工具箱清单包含重复项目编号')
    tools.set(appId, { appId, key, name, owner, description })
  }
  if (!tools.size) throw Error('找不到已安装工具箱的项目清单')
  return tools
}

export function syncToolboxCatalog(store, tools) {
  if (!tools.size || !store.one("SELECT 1 FROM projects WHERE appId=? AND form='toolbox'", toolboxId))
    return false
  const current = new Map(store.all(`
    SELECT a.id, a.name, a.owner, a.lifecycle FROM apps a JOIN projects p ON p.appId=a.id
    WHERE p.parentId=? AND p.source='reference' AND p.form='module'
  `, toolboxId).map((row) => [row.id, row]))
  const updates = [...tools.values()].filter(({ appId, name, owner }) => {
    const row = current.get(appId)
    return !row || row.name !== name || row.owner !== owner || row.lifecycle !== 'active'
  })
  const removed = [...current.values()].filter((row) => row.lifecycle === 'active' && !tools.has(row.id))
  const firstSync = !store.one('SELECT 1 FROM meta WHERE key=?', syncedKey)
  if (!firstSync && updates.length === 0 && removed.length === 0) return false
  store.transaction(() => {
    for (const { appId, name, owner, description } of updates) {
      if (current.has(appId)) {
        store.exec("UPDATE apps SET name=?,owner=?,lifecycle='active' WHERE id=?", name, owner, appId)
      } else {
        store.exec(`
          INSERT INTO apps (id,name,kind,description,owner,folder,url,icon,demo,tokenHash,created,lastSeen,reported,mode)
          VALUES(?,?,'tool',?,?,'','','code',0,'',?,NULL,'healthy','desktop')
        `, appId, name, description, owner, Date.now())
        store.exec("INSERT INTO projects(appId,form,parentId,source) VALUES(?,'module',?,'reference')", appId, toolboxId)
      }
    }
    for (const { id } of removed) store.exec("UPDATE apps SET lifecycle='archived' WHERE id=?", id)
    if (firstSync) store.exec('INSERT INTO meta(key,value) VALUES(?,?)', syncedKey, '1')
  })
  return true
}

async function syncToolboxSourceFolders(store, tools) {
  const missing = store.all(`
    SELECT a.id FROM apps a JOIN projects p ON p.appId=a.id
    WHERE p.parentId=? AND p.form='module' AND p.source='reference'
      AND a.lifecycle='active' AND a.folder=''
  `, toolboxId)
  if (!missing.length) return false
  const root = process.env.STACKPILOT_TOOLBOX_SOURCE ||
    store.one("SELECT value FROM meta WHERE key='toolbox-source-root'")?.value ||
    store.one('SELECT folder FROM apps WHERE id=?', toolboxId)?.folder
  if (!root || !path.isAbsolute(root)) return false
  let manifest
  try {
    manifest = JSON.parse(await readFile(path.join(root, 'integration', 'tools.json'), 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return false
    throw error
  }
  if (manifest?.schemaVersion !== 1 || !manifest.tools) return false

  const folders = await Promise.all(missing.map(async ({ id }) => {
    const key = tools.get(id)?.key
    if (!key || !Object.hasOwn(manifest.tools, key)) return null
    const source = manifest.tools[key]?.source
    if (typeof source !== 'string' || !source.trim()) return null
    const folder = path.resolve(root, source)
    if (folder === path.resolve(root)) return null
    if (!(await stat(folder).catch(() => null))?.isDirectory()) return null
    return [id, folder]
  }))
  if (!folders.some(Boolean)) return false
  return store.transaction(() => {
    let changed = false
    for (const entry of folders) {
      if (!entry) continue
      const [id, folder] = entry
      if (store.exec("UPDATE apps SET folder=? WHERE id=? AND folder=''", folder, id).changes)
        changed = true
    }
    return changed
  })
}

export function toolboxChatProjects(store) {
  return new Set(store.all(`
    SELECT a.id FROM apps a JOIN projects p ON p.appId=a.id
    WHERE p.parentId=? AND p.form='module' AND p.source='reference'
      AND a.lifecycle='active' AND a.folder<>''
  `, toolboxId).map(({ id }) => id))
}

export function applyToolboxAssignments(store, { apps, officeSeats }) {
  if (!store.one('SELECT 1 FROM meta WHERE key=?', syncedKey)) return
  const managed = apps.filter(({ project }) =>
    project.parentId === toolboxId && project.form === 'module' && project.source === 'reference')
  const managedIds = new Set(managed.map(({ id }) => id))
  const seatsByName = new Map()
  for (const seat of officeSeats) {
    seat.manualAppIds = seat.appIds.filter((id) => !managedIds.has(id))
    seat.toolboxAppIds = []
    const name = personName(seat.name)
    if (name) {
      const matches = seatsByName.get(name) ?? []
      matches.push(seat)
      seatsByName.set(name, matches)
    }
  }
  for (const app of managed) {
    app.toolboxManaged = true
    if (app.lifecycle !== 'active') continue
    const owner = personName(app.owner)
    const matches = seatsByName.get(owner) ?? seatsByName.get(ownerAliases.get(owner))
    if (matches?.length === 1) matches[0].toolboxAppIds.push(app.id)
  }
  for (const seat of officeSeats)
    seat.appIds = [...seat.manualAppIds, ...seat.toolboxAppIds]
}

const stamp = ({ dev, ino, mtimeMs, ctimeMs, size }) => [dev, ino, mtimeMs, ctimeMs, size].join(':')

export function createToolboxCatalogSync(store, findToolbox = findInstalledToolbox) {
  let previousKey
  let catalog
  return async function check() {
    if (!store.one("SELECT 1 FROM projects WHERE appId=? AND form='toolbox'", toolboxId)) return false
    const installed = await findToolbox()
    if (!installed) return false
    const { archive, version } = installed
    const before = await stat(archive)
    const key = [archive, version, stamp(before)].join(':')
    if (key !== previousKey) {
      uncache(archive)
      const file = statFile(archive, catalogFile, false)
      if (!Number.isSafeInteger(file.size) || file.size <= 0 || file.size > 2 * 1024 * 1024 || file.unpacked || file.link)
        throw Error('工具箱项目清单不可读取')
      const tools = parseToolboxCatalog(extractFile(archive, catalogFile, false).toString('utf8'))
      if (stamp(await stat(archive)) !== stamp(before)) return false
      catalog = tools
      previousKey = key
    }
    const catalogChanged = syncToolboxCatalog(store, catalog)
    const foldersChanged = await syncToolboxSourceFolders(store, catalog)
    return catalogChanged || foldersChanged
  }
}
