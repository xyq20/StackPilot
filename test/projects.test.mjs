import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { openStore } from '../server/store.mjs'
import { createToolboxReleaseSync, seedProjects, setProject, syncGithub } from '../server/projects.mjs'
import { installedToolboxVersion } from '../server/toolbox-version.mjs'

const toolbox = 'ZSZ-TOOLS',
  moduleId = 'ZSZ-SYCM'
const repo = 'https://github.com/xyq20/ZSZ-Tools'
const app = {
  name: '库存核对',
  kind: 'tool',
  description: '',
  owner: '',
  folder: '',
  url: '',
  timeout: 15,
  mode: 'desktop',
  usage: '',
}

test('当前版本读取已安装的工具箱，核对应用标识并允许用户目录安装', async () => {
  const reads = []
  const readInfo = async (file) => {
    reads.push(file)
    if (file.startsWith('/Applications/')) return ['some.other.app', '9.9.9']
    return ['local.team.toolkit', '0.4.37']
  }
  assert.equal(await installedToolboxVersion({
    platform: 'darwin', home: '/Users/fixture', readInfo,
  }), 'v0.4.37')
  assert.deepEqual(reads, [
    '/Applications/钊叔工具箱.app/Contents/Info.plist',
    '/Users/fixture/Applications/钊叔工具箱.app/Contents/Info.plist',
  ])
  assert.equal(await installedToolboxVersion({
    platform: 'linux', readInfo: () => assert.fail('只读取 Mac 应用'),
  }), null)
})

test('参考档案来自正式版本导航；旧项目无损迁移；来源和真实状态独立', (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'stackpilot-project-'))
  const file = path.join(dir, 'workspace.sqlite')
  let store = openStore(file, false)
  t.after(() => {
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const real = store.register(app)
  store.heartbeat(real.id, 'healthy', '')
  const before = store.snapshot().apps[0]
  // The previous catalog already had programs and releases, without project metadata.
  store.db.exec('DROP TABLE projects; ALTER TABLE releases DROP COLUMN github')
  store.db.close()
  store = openStore(file, true)
  const w = store.snapshot()
  const moved = w.apps.find((a) => a.id === real.id)
  assert.equal(moved.lastSeen, before.lastSeen)
  assert.equal(moved.project.source, 'manual')
  assert.ok(store.authenticate(real.id, real.token))
  const reference = w.apps.filter((a) => a.project.source === 'reference')
  assert.equal(reference.length, 8)
  assert.ok(
    reference.every((a) => !a.demo && !a.lastSeen && a.health === 'pending'),
  )
  assert.ok(reference.every((a) => a.folder === '' && a.project.machine === ''))
  assert.deepEqual(
    reference
      .filter((a) => a.project.parentId === toolbox)
      .map((a) => a.name)
      .sort(),
    [
      '销售月报',
      '批量导入价格',
      '自动库存填写',
      '分级总表',
      '淘宝素材上传',
      '淘宝商品提醒',
      '生意参谋数据抓取',
    ].sort(),
  )
  assert.equal(reference.find((a) => a.id === moduleId).owner, '董卓')
  assert.equal(w.apps.find((a) => a.id === 'IMAGE-PIPE').project.form, 'remote')
  assert.equal(w.apps.find((a) => a.id === 'IMAGE-PIPE').project.source, 'demo')
  assert.deepEqual(
    w.releases
      .filter((r) => r.github)
      .map((r) => [r.version, r.appId, r.url, r.time]),
    [
      [
        'v0.4.24',
        toolbox,
        repo + '/releases/tag/v0.4.24',
        Date.parse('2026-11-19T06:48:59Z'),
      ],
    ],
  )
  store.db.close()
  store = openStore(file, true)
  assert.equal(store.snapshot().apps.length, w.apps.length)
})

test('已登记的工具说明只升级一次，逐字段保留手工修改', (t) => {
  const store = openStore(':memory:', true)
  t.after(() => store.db.close())
  const { db } = store
  const read = db.prepare('SELECT description,usage FROM apps WHERE id=?')
  const change = db.prepare('UPDATE apps SET description=?,usage=? WHERE id=?')
  const report = 'ZSZ-REPORT', reminder = 'ZSZ-REMINDER'
  const reportDefaults = read.get(report)
  const reminderDefaults = read.get(reminder)
  const oldReport = '按月份汇总快麦店铺销售和退款，核对后导出 Excel。'
  const oldReminder = '按配置时间巡检商品创建日期，并发送 7 天或 15 天节点提醒。'
  change.run('财务部每月对账', oldReport, report)
  change.run(oldReminder, '店长负责配置飞书', reminder)
  db.exec("DELETE FROM meta WHERE key='project-descriptions-2'")

  seedProjects(db, false)
  assert.equal(read.get(report).description, '财务部每月对账')
  assert.equal(read.get(report).usage, reportDefaults.usage)
  assert.equal(read.get(reminder).description, reminderDefaults.description)
  assert.equal(read.get(reminder).usage, '店长负责配置飞书')

  change.run(oldReport, oldReport, report)
  seedProjects(db, true)
  assert.equal(read.get(report).description, oldReport)
})

test('新登记与项目归属原子保存，子模块继承入口且工具箱不能成环', (t) => {
  const s = openStore(':memory:', true)
  t.after(() => s.db.close())
  const count = s.snapshot().apps.length
  assert.throws(
    () =>
      s.register({ ...app, project: { form: 'module', parentId: 'missing' } }),
    { status: 400 },
  )
  assert.equal(s.snapshot().apps.length, count)
  const { id } = s.register({
    ...app,
    project: { form: 'module', parentId: toolbox, source: 'reference' },
  })
  const project = () => s.snapshot().apps.find((a) => a.id === id).project
  assert.equal(project().source, 'manual')
  assert.equal(project().repo, repo)
  assert.equal(project().releaseUrl, repo + '/releases')
  assert.throws(
    () => setProject(s.db, toolbox, { form: 'module', parentId: toolbox }),
    { status: 400 },
  )
  assert.throws(() => setProject(s.db, toolbox, { form: 'other' }), {
    status: 409,
  })
  assert.throws(
    () =>
      setProject(s.db, id, { form: 'remote', remoteUrl: 'file:///tmp/file' }),
    { status: 400 },
  )
  assert.throws(
    () =>
      setProject(s.db, id, {
        form: 'remote',
        remoteUrl: 'https://user:pw@example.com/',
      }),
    { status: 400 },
  )
  setProject(s.db, id, {
    form: 'remote',
    remoteUrl: 'rustdesk://123456789',
    machine: '测试机',
    source: 'demo',
  })
  assert.equal(project().source, 'manual')
  assert.equal(project().machine, '测试机')
  assert.equal(project().repo, '')
  setProject(s.db, id, { form: 'remote', remoteUrl: 'vnc://192.168.0.38' })
  assert.equal(project().remoteUrl, 'vnc://192.168.0.38')
  for (const remoteUrl of [
    'vnc://user:secret@192.168.0.38/',
    'vnc://192.168.0.38:65536',
    'vnc://192.168.0.38/?password=secret',
  ]) {
    assert.throws(() => setProject(s.db, id, { form: 'remote', remoteUrl }), { status: 400 })
  }
})

test('GitHub 刷新定位父级、校验正式版本、幂等且失败时保留缓存', async (t) => {
  const s = openStore(':memory:', true)
  t.after(() => s.db.close())
  let draft = false
  const ok = async (url) => {
    assert.equal(
      url,
      'https://api.github.com/repos/xyq20/ZSZ-Tools/releases/latest',
    )
    return Response.json({
      tag_name: 'v-test',
      name: '测试',
      body: '一条模拟正式发布响应',
      draft,
      prerelease: false,
      published_at: '2026-12-01T10:00:00Z',
    })
  }
  assert.equal((await syncGithub(s.db, moduleId, ok)).appId, toolbox)
  assert.equal((await syncGithub(s.db, toolbox, ok)).updated, false)
  const releases = s.snapshot().releases
  assert.equal(
    releases.filter((r) => r.github && r.version === 'v-test').length,
    1,
  )
  draft = true
  await assert.rejects(syncGithub(s.db, moduleId, ok), { status: 502 })
  await assert.rejects(
    syncGithub(s.db, moduleId, async () => new Response(null, { status: 404 })),
    { status: 404 },
  )
  await assert.rejects(
    syncGithub(s.db, moduleId, async () => new Response(null, { status: 429 })),
    { status: 429 },
  )
  await assert.rejects(
    syncGithub(s.db, moduleId, async () => {
      throw Error('offline')
    }),
    { status: 502 },
  )
  assert.deepEqual(s.snapshot().releases, releases)
  await assert.rejects(
    syncGithub(s.db, 'IMAGE-PIPE', () => assert.fail('不应联网')),
    { status: 400 },
  )
})

test('工具箱每六小时检查一次，重启不重复请求，故障保留上次版本', async (t) => {
  const store = openStore(':memory:', true)
  t.after(() => store.db.close())
  const sixHours = 6 * 60 * 60 * 1000
  let time = Date.parse('2026-11-24T06:30:00Z')
  let version = 'v0.4.65'
  let fetches = 0
  let offline = false
  const releaseVersions = () => store.snapshot().releases
    .filter((release) => release.appId === toolbox && release.github)
    .map((release) => release.version)
  const options = {
    now: () => time,
    fetchRelease: async (url) => {
      assert.equal(url, 'https://api.github.com/repos/xyq20/ZSZ-Tools/releases/latest')
      fetches++
      if (offline) throw Error('offline')
      return Response.json({
        tag_name: version, draft: false, prerelease: false,
        published_at: version === 'v0.4.65' ? '2026-11-24T06:24:16Z' : '2026-11-24T07:00:00Z',
      })
    },
  }
  const sync = createToolboxReleaseSync(store.db, options)
  assert.deepEqual(await Promise.all([sync.check(), sync.check()]), [true, false])
  assert.equal(sync.nextDelay(), sixHours)
  const restarted = createToolboxReleaseSync(store.db, options)
  time += sixHours - 1
  assert.equal(await restarted.check(), false)
  assert.equal(restarted.nextDelay(), 1)
  assert.equal(fetches, 1)
  assert.equal(releaseVersions()[0], 'v0.4.65')

  time++
  version = 'v0.4.66'
  offline = true
  await assert.rejects(restarted.check(), { status: 502 })
  assert.equal(releaseVersions()[0], 'v0.4.65')
  offline = false
  assert.equal(await restarted.check(), false)
  assert.equal(fetches, 2)
  time += sixHours
  assert.equal(await restarted.check(), true)
  assert.equal(fetches, 3)
  assert.deepEqual(releaseVersions(), ['v0.4.66', 'v0.4.65', 'v0.4.24'])
})
