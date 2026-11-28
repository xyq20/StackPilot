import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)

async function readBundleInfo(file) {
  const { stdout } = await run('/usr/libexec/PlistBuddy', [
    '-c', 'Print :CFBundleIdentifier',
    '-c', 'Print :CFBundleShortVersionString',
    file,
  ], { timeout: 1500 })
  return stdout.trim().split('\n')
}

export async function findInstalledToolbox({
  platform = process.platform,
  home = homedir(),
  readInfo = readBundleInfo,
} = {}) {
  if (platform !== 'darwin') return null
  for (const directory of ['/Applications', path.join(home, 'Applications')]) {
    const file = path.join(directory, '钊叔工具箱.app', 'Contents', 'Info.plist')
    try {
      const [id, version] = await readInfo(file)
      if (id === 'local.team.toolkit' && /^\d+(?:\.\d+){1,3}$/.test(version))
        return {
          version: 'v' + version,
          archive: path.join(directory, '钊叔工具箱.app', 'Contents', 'Resources', 'app.asar'),
        }
    } catch {
      // A system-wide installation is optional. Check the user's Applications next.
    }
  }
  return null
}

export async function installedToolboxVersion(options) {
  return (await findInstalledToolbox(options))?.version ?? null
}
