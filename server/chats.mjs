import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { validateRemoteUrl } from './projects.mjs'

const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const threadInput = new RegExp('^(?:codex://threads/)?(' + uuid + ')/?$', 'i')
export function parseThreadId(input) {
  if (typeof input !== 'string' || input.length > 160) return null
  return input.trim().match(threadInput)?.[1].toLowerCase() ?? null
}
const installed = new WeakSet()
const localLimit = 3
const createLinks = `CREATE TABLE chat_links (
  id TEXT PRIMARY KEY, appId TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
  threadId TEXT NOT NULL, title TEXT NOT NULL, cwd TEXT NOT NULL,
  location TEXT NOT NULL CHECK(location IN ('local','remote')),
  machine TEXT NOT NULL COLLATE NOCASE,
  CHECK((location='local' AND machine='') OR (location='remote' AND machine<>'')),
  UNIQUE(appId,location,machine,threadId)
)`
const linkRows = `SELECT l.id,l.appId,l.threadId,l.title,l.cwd,l.location,l.machine,l.lastActivity,
                       coalesce(s.url,'') AS stationUrl FROM chat_links l
                   LEFT JOIN chat_stations s ON l.location='remote' AND s.machine=l.machine`
function transact(store, fn) {
  store.db.exec('BEGIN IMMEDIATE')
  try {
    const result = fn()
    store.db.exec('COMMIT')
    return result
  } catch (error) {
    store.db.exec('ROLLBACK')
    throw error
  }
}
function install(store) {
  if (installed.has(store.db)) return
  transact(store, () => {
    const columns = store.all('PRAGMA table_info(chat_links)')
    if (!columns.length) store.db.exec(createLinks)
    else if (!columns.some((c) => c.name === 'location')) {
      store.db.exec('ALTER TABLE chat_links RENAME TO chat_links_local_v1')
      store.db.exec(createLinks)
      store.db
        .exec(`INSERT INTO chat_links(id,appId,threadId,title,cwd,location,machine)
        SELECT id,appId,threadId,title,cwd,'local','' FROM chat_links_local_v1 ORDER BY rowid`)
      store.db.exec('DROP TABLE chat_links_local_v1')
    }
    store.db.exec(
      'CREATE TABLE IF NOT EXISTS chat_stations(machine TEXT PRIMARY KEY COLLATE NOCASE, url TEXT NOT NULL)',
    )
    if (!columns.some((c) => c.name === 'managed'))
      store.db.exec(
        'ALTER TABLE chat_links ADD COLUMN managed INTEGER NOT NULL DEFAULT 0',
      )
    if (!columns.some((c) => c.name === 'lastActivity'))
      store.db.exec(
        'ALTER TABLE chat_links ADD COLUMN lastActivity INTEGER NOT NULL DEFAULT 0',
      )
    store.db.exec(`CREATE TABLE IF NOT EXISTS chat_local_exclusions(
      appId TEXT NOT NULL REFERENCES apps(id) ON DELETE CASCADE,
      threadId TEXT NOT NULL, PRIMARY KEY(appId,threadId)
    )`)
  })
  installed.add(store.db)
}
export function withChatLinks(store, snapshot) {
  install(store)
  return {
    ...snapshot,
    chatLinks: store.all(
      linkRows + ' ORDER BY l.lastActivity DESC,l.rowid DESC',
    ),
  }
}

function textField(value, name, max, required, fail) {
  if (
    typeof value !== 'string' ||
    value.length > max ||
    value.includes('\0') ||
    (required && !value.trim())
  )
    throw fail(400, name + '格式无效')
  return value.trim().normalize('NFC')
}
function checkedProject(store, value, fail) {
  const id = textField(value, '项目编号', 128, true, fail)
  if (!store.one('SELECT 1 FROM apps WHERE id=?', id))
    throw fail(400, '导入清单或关联目标包含未登记的项目：' + id)
  return id
}
function stationUrl(input, fail) {
  return validateRemoteUrl(textField(input, '远控入口', 2048, false, fail))
}
function writeStation(store, machine, url) {
  store.exec(
    'INSERT INTO chat_stations(machine,url) VALUES(?,?) ON CONFLICT(machine) DO UPDATE SET url=excluded.url',
    machine,
    url,
  )
}
function putLink(store, link) {
  const {
    appId,
    threadId,
    title,
    cwd,
    location,
    machine,
    managed = 0,
    lastActivity = 0,
  } = link
  const key = [appId, location, machine, threadId]
  const existing = store.one(
    'SELECT id,title,cwd,managed,lastActivity FROM chat_links WHERE appId=? AND location=? AND machine=? AND threadId=?',
    ...key,
  )
  if (existing) {
    if (
      existing.title === title &&
      existing.cwd === cwd &&
      existing.managed === managed &&
      existing.lastActivity === lastActivity
    )
      return { id: existing.id, status: 'unchanged' }
    store.exec(
      'UPDATE chat_links SET title=?,cwd=?,managed=?,lastActivity=? WHERE id=?',
      title,
      cwd,
      managed,
      lastActivity,
      existing.id,
    )
    return { id: existing.id, status: 'updated' }
  }
  const id = randomUUID()
  store.exec(
    'INSERT INTO chat_links(id,appId,location,machine,threadId,title,cwd,managed,lastActivity) VALUES(?,?,?,?,?,?,?,?,?)',
    id,
    ...key,
    title,
    cwd,
    managed,
    lastActivity,
  )
  return { id, status: 'added' }
}

function codexHome() {
  return (
    process.env.STACKPILOT_CODEX_HOME ||
    process.env.CODEX_HOME ||
    path.join(homedir(), '.codex')
  )
}

// The desktop index can change between Codex versions. Query only the columns
// needed for discovery and open the existing database with a read-only handle.
export function localChats({
  home = codexHome(),
  q = '',
  limit = 25,
  offset = 0,
  threadId,
  hints = [],
  forSync = false,
  includeArchived = false,
} = {}) {
  const unavailable = { available: false, threads: [], total: 0 }
  let db
  try {
    const names = readdirSync(home)
      .map((name) => /^state_(\d+)\.sqlite$/.exec(name))
      .filter(Boolean)
    const filename = names.sort((a, b) => Number(b[1]) - Number(a[1]))[0]?.[0]
    if (!filename) return unavailable
    db = new DatabaseSync(path.join(home, filename), { readOnly: true })
    db.exec('BEGIN')
    const columns = new Set(
      db
        .prepare('PRAGMA table_info(threads)')
        .all()
        .map((c) => c.name),
    )
    if (!['id', 'title', 'cwd', 'source'].every((name) => columns.has(name)))
      return unavailable
    const title = columns.has('name')
      ? "coalesce(nullif(trim(name),''),title,'')"
      : "coalesce(title,'')"
    const ex = '(substr(' + title + ',1,160))'
    const filters = [
      "lower(source) NOT LIKE '%subagent%'",
      "lower(source) NOT LIKE '%sub_agent%'",
    ]
    if (columns.has('agent_path'))
      filters.push("coalesce(agent_path,'') IN ('','/root')")
    if (columns.has('agent_role')) filters.push("coalesce(agent_role,'')=''")
    if (columns.has('attached_thread_parent_id'))
      filters.push('attached_thread_parent_id IS NULL')
    if (columns.has('thread_source'))
      filters.push(
        "coalesce(thread_source,'') NOT IN ('subagent','guardian_review')",
      )
    if (columns.has('archived') && !threadId && !forSync && !includeArchived)
      filters.push('coalesce(archived,0)=0')
    const params = []
    if (threadId) {
      filters.push('id=?')
      params.push(threadId)
    }
    if (q) {
      filters.push(
        'instr(lower(' + ex + " || ' ' || cwd || ' ' || id),lower(?))>0",
      )
      params.push(q)
    }
    if (hints.length) {
      filters.push(
        '(' +
          hints
            .map(() => 'instr(lower(' + ex + " || ' ' || cwd),lower(?))>0")
            .join(' OR ') +
          ')',
      )
      params.push(...hints)
    }
    const where = filters.join(' AND ')
    const timestamps = [
      'recency_at_ms',
      'recency_at',
      'updated_at_ms',
      'updated_at',
      'created_at_ms',
      'created_at',
    ]
      .filter((key) => columns.has(key))
      .map(
        (key) => 'nullif(' + key + ',0)' + (key.endsWith('_ms') ? '' : '*1000'),
      )
    const activity = timestamps.length
      ? 'coalesce(' + [...timestamps, '0'].join(',') + ')'
      : '0'
    let roots = null
    if (
      forSync &&
      db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name='projects'",
        )
        .get()
    ) {
      roots = db
        .prepare(
          `SELECT p.id,r.path FROM projects p LEFT JOIN project_roots r
        ON r.project_id=p.id ORDER BY p.id,r.position`,
        )
        .all()
    }
    const total = Number(
      db
        .prepare('SELECT count(*) AS n FROM threads WHERE ' + where)
        .get(...params).n,
    )
    const projectId =
      forSync && columns.has('project_id') ? 'project_id' : 'NULL'
    const rows = db
      .prepare(
        `SELECT id AS threadId, ${ex} AS title, substr(cwd,1,2048) AS cwd,
          ${activity} AS lastActivity, ${projectId} AS projectId
        FROM threads WHERE ${where}
        ORDER BY lastActivity DESC,id DESC LIMIT ? OFFSET ?`,
      )
      .all(...params, forSync ? -1 : limit, offset)
    return {
      available: true,
      total,
      ...(forSync ? { roots } : {}),
      threads: rows
        .filter((r) => parseThreadId(r.threadId))
        .map((r) => ({
          threadId: parseThreadId(r.threadId),
          cwd: r.cwd ?? '',
          ...(forSync || threadId ? { lastActivity: r.lastActivity } : {}),
          ...(forSync ? { projectId: r.projectId } : {}),
          title:
            r.title
              .split(/\r?\n/)
              .find((s) => s.trim())
              ?.trim() || '未命名对话',
        })),
    }
  } catch {
    return unavailable
  } finally {
    db?.close()
  }
}

function folderKey(value) {
  if (!value) return ''
  let folder = value.normalize('NFC')
  if (folder.startsWith('~/')) folder = path.join(homedir(), folder.slice(2))
  if (/^(?:[a-z]:[\\/]|\\\\)/i.test(folder))
    return path.win32
      .normalize(folder)
      .replaceAll('\\', '/')
      .toLowerCase()
      .replace(/\/$/, '')
  if (!path.posix.isAbsolute(folder)) return ''
  return path.posix.normalize(folder).replace(/\/$/, '') || '/'
}

// A null entry marks a directory claimed by more than one project.
function addFolder(byFolder, folder, id) {
  if (folder)
    byFolder.set(
      folder,
      byFolder.has(folder) && byFolder.get(folder) !== id ? null : id,
    )
}
function closestFolder(byFolder, cwd) {
  let folder = folderKey(cwd)
  while (folder) {
    if (byFolder.has(folder)) return byFolder.get(folder)
    const parent = path.posix.dirname(folder)
    if (parent === folder || parent === '.') break
    folder = parent
  }
  return null
}
function matchProjects(apps, roots) {
  const byFolder = new Map()
  for (const app of apps) addFolder(byFolder, folderKey(app.folder), app.id)
  if (roots === null) return (thread) => closestFolder(byFolder, thread.cwd)

  const primary = new Map()
  const extra = new Map()
  const rootByProject = new Map()
  for (const { id, path: value } of roots) {
    const folder = folderKey(value)
    if (rootByProject.has(id)) addFolder(extra, folder, id)
    else {
      rootByProject.set(id, folder)
      addFolder(primary, folder, id)
    }
  }
  // A project's own root takes priority over another project's attached folder.
  const projectFolders = new Map([...extra, ...primary])
  return (thread) => {
    const projectId =
      thread.projectId || closestFolder(projectFolders, thread.cwd)
    const root = rootByProject.get(projectId)
    if (root && primary.get(root) === projectId) return byFolder.get(root)
    return null
  }
}

export function syncLocal(store, fail, appIds = null) {
  const snapshot = localChats({ forSync: true })
  if (!snapshot.available) throw fail(503, '无法读取本机 Codex 项目与会话索引')
  install(store)
  return transact(store, () => {
    const apps = store.all(
      "SELECT id,folder FROM apps WHERE demo=0 AND folder<>''",
    )
    const match = matchProjects(apps, snapshot.roots)
    const current = new Set(
      apps
        .filter((app) => match({ cwd: app.folder }) === app.id)
        .map((app) => app.id),
    )
    const activity = new Map(
      snapshot.threads.map((t) => [t.threadId, t.lastActivity]),
    )
    // The old manager allowed more than three manual links. Apply the limit only
    // during sync, using indexed activity, cached activity, then insertion order.
    const localLinks =
      store.all(`SELECT id,appId,threadId,managed,lastActivity FROM chat_links
      WHERE location='local' ORDER BY rowid DESC`)
    const lastActive = (link) =>
      activity.get(link.threadId) || link.lastActivity
    localLinks.sort((a, b) => lastActive(b) - lastActive(a))
    const result = {
      added: 0,
      updated: 0,
      unchanged: 0,
      skipped: 0,
      removed: 0,
      total: snapshot.threads.length,
    }
    const manual = new Set()
    const auto = new Map()
    const occupied = new Map()
    const key = (appId, threadId) => JSON.stringify([appId, threadId])
    for (const link of localLinks) {
      if (appIds && (!appIds.has(link.appId) || !current.has(link.appId))) continue
      const pair = key(link.appId, link.threadId)
      if (link.managed) auto.set(pair, link.id)
      else {
        const count = occupied.get(link.appId) || 0
        if (!appIds && current.has(link.appId) && count >= localLimit) {
          store.exec('DELETE FROM chat_links WHERE id=?', link.id)
          result.removed++
          continue
        }
        manual.add(pair)
        occupied.set(link.appId, count + 1)
      }
    }
    const excluded = new Set(
      store
        .all('SELECT appId,threadId FROM chat_local_exclusions')
        .map((row) => key(row.appId, row.threadId)),
    )
    for (const thread of snapshot.threads) {
      const appId = match(thread)
      const pair = key(appId, thread.threadId)
      const pinned = manual.has(pair)
      const count = occupied.get(appId) || 0
      if (!appId || (appIds && !appIds.has(appId)) ||
        excluded.has(pair) || (!pinned && count >= localLimit)) {
        result.skipped++
        continue
      }
      const saved = putLink(store, {
        ...thread,
        appId,
        location: 'local',
        machine: '',
        managed: pinned ? 0 : 1,
      })
      result[saved.status]++
      if (!pinned) occupied.set(appId, count + 1)
      auto.delete(pair)
    }
    for (const id of auto.values()) {
      store.exec('DELETE FROM chat_links WHERE id=?', id)
      result.removed++
    }
    return result
  })
}

export async function handleChatRequest({
  req,
  route,
  store,
  json,
  body,
  fail,
}) {
  if (
    route !== '/api/chats' &&
    route !== '/api/chat-links' &&
    route !== '/api/chat-stations' &&
    !route.startsWith('/api/chat-links/')
  )
    return false
  install(store)
  if (route === '/api/chats') {
    if (req.method !== 'GET') throw fail(405, '请使用 GET 查询会话')
    const params = new URL(req.url, 'http://localhost').searchParams
    const limit = Math.min(
      100,
      Math.max(1, Number.parseInt(params.get('limit'), 10) || 25),
    )
    const offset = Math.min(
      1000000,
      Math.max(0, Number.parseInt(params.get('offset'), 10) || 0),
    )
    const hints = params
      .getAll('hint')
      .map((v) => v.trim().slice(0, 160))
      .filter((v) => v.length >= 2)
      .slice(0, 4)
    json(
      200,
      localChats({
        q: (params.get('q') || '').trim().slice(0, 160),
        limit,
        offset,
        hints,
        includeArchived: params.get('includeArchived') === '1',
      }),
    )
    return true
  }
  if (req.method !== 'POST') throw fail(405, '请使用 POST 更新关联')
  const data =
    route === '/api/chat-links/import'
      ? await body(req, 2 * 1024 * 1024)
      : await body(req)
  if (route === '/api/chat-links/sync-local') {
    json(200, syncLocal(store, fail))
    return true
  }
  if (route === '/api/chat-stations') {
    const machine = textField(data.machine, '设备名', 120, true, fail)
    const url = stationUrl(data.url, fail)
    writeStation(store, machine, url)
    json(200, { machine, url })
    return true
  }
  if (route === '/api/chat-links/import') {
    if (
      data.format !== 'stackpilot-chat-links' ||
      data.version !== 1 ||
      !Array.isArray(data.links) ||
      data.links.length < 1 ||
      data.links.length > 200
    )
      throw fail(400, '需要版本 1 的会话清单，每次可导入 1 至 200 条')
    const machine = textField(data.machine, '来源电脑', 120, true, fail)
    const remoteUrl = stationUrl(data.stationUrl ?? '', fail)
    const links = data.links.map((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item))
        throw fail(400, '对话记录格式无效')
      const appId = checkedProject(store, item.appId, fail)
      const threadId = parseThreadId(item.threadId)
      if (!threadId) throw fail(400, '清单中包含无效的会话编号')
      return {
        appId,
        threadId,
        title: textField(item.title, '对话标题', 160, true, fail),
        cwd: textField(item.cwd, '工作目录', 2048, false, fail),
        location: 'remote',
        machine,
      }
    })
    const counts = transact(store, () => {
      const result = { added: 0, updated: 0, unchanged: 0, total: links.length }
      for (const link of links) result[putLink(store, link).status]++
      if (remoteUrl) writeStation(store, machine, remoteUrl)
      return result
    })
    json(200, counts)
    return true
  }
  if (route === '/api/chat-links') {
    const appId = checkedProject(store, data.appId, fail)
    const threadId = parseThreadId(data.threadId)
    if (!threadId) throw fail(400, '请提供 Codex 对话链接或有效的 UUID')
    const location = data.location ?? 'local'
    if (!['local', 'remote'].includes(location)) throw fail(400, '会话来源无效')
    const remote = location === 'remote'
    const machine = remote
      ? textField(data.machine, '来源电脑', 120, true, fail)
      : ''
    const remoteUrl = remote ? stationUrl(data.stationUrl ?? '', fail) : ''
    const local = remote ? null : localChats({ threadId, limit: 1 }).threads[0]
    const title =
      local?.title ||
      textField(data.title ?? '', '对话标题', 160, false, fail) ||
      'Codex 对话 ' + threadId.slice(0, 8)
    const cwd =
      local?.cwd || textField(data.cwd ?? '', '工作目录', 2048, false, fail)
    const result = transact(store, () => {
      if (remoteUrl) writeStation(store, machine, remoteUrl)
      if (!remote) {
        const localLinks = store.all(
          "SELECT threadId FROM chat_links WHERE appId=? AND location='local'",
          appId,
        )
        if (
          localLinks.length >= localLimit &&
          !localLinks.some((l) => l.threadId === threadId)
        )
          throw fail(409, '每个项目最多关联 3 个本机会话，请先移除一条关联')
        store.exec(
          'DELETE FROM chat_local_exclusions WHERE appId=? AND threadId=?',
          appId,
          threadId,
        )
      }
      return putLink(store, {
        appId,
        threadId,
        title,
        cwd,
        location,
        machine,
        lastActivity: local?.lastActivity || 0,
      })
    })
    json(200, store.one(linkRows + ' WHERE l.id=?', result.id))
    return true
  }
  const match = route.match(/^\/api\/chat-links\/([a-f\d-]+)\/unlink$/i)
  if (!match) throw fail(404, '找不到该接口')
  transact(store, () => {
    store.exec(
      `INSERT OR IGNORE INTO chat_local_exclusions(appId,threadId)
      SELECT appId,threadId FROM chat_links WHERE id=? AND location='local'`,
      match[1],
    )
    store.exec('DELETE FROM chat_links WHERE id=?', match[1])
  })
  json(200, { ok: true })
  return true
}
