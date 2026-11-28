import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const run = promisify(execFile)

async function githubProxy() {
  const configured = process.env.https_proxy || process.env.HTTPS_PROXY
    || process.env.all_proxy || process.env.ALL_PROXY
  if (configured) return configured
  if (process.platform === 'darwin') {
    const { stdout } = await run('/usr/sbin/scutil', ['--proxy'], { timeout: 1500 })
    const read = (key) => stdout.match(new RegExp('^\\s*' + key + '\\s*:\\s*([^\\r\\n]+)', 'm'))?.[1].trim()
    for (const [type, scheme] of [['HTTPS', 'http'], ['SOCKS', 'socks5h']]) {
      const host = read(type + 'Proxy')
      const port = read(type + 'Port')
      if (read(type + 'Enable') === '1' && host && /^\d+$/.test(port))
        return scheme + '://' + (host.includes(':') ? '[' + host + ']' : host) + ':' + port
    }
  }
  throw Error('当前系统未配置 GitHub 访问代理')
}

export async function fetchGithubRelease(url, { headers = {} } = {}) {
  const proxy = await githubProxy()
  const command = process.platform === 'darwin' ? '/usr/bin/curl' : 'curl'
  const args = [
    '--disable', '--silent', '--show-error', '--max-time', '10',
    '--proxy', proxy, '--noproxy', '', '--proto', '=https',
    '--write-out', '\n%{http_code}',
  ]
  for (const [key, value] of Object.entries(headers))
    args.push('--header', key + ': ' + value)
  let stdout
  try {
    ({ stdout } = await run(command, [...args, url], {
      timeout: 11_000, maxBuffer: 2 * 1024 * 1024,
    }))
  } catch {
    throw Error('无法通过本机代理访问 GitHub')
  }
  const end = stdout.lastIndexOf('\n')
  return new Response(stdout.slice(0, end), { status: Number(stdout.slice(end + 1)) })
}
