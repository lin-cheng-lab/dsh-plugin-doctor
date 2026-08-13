/**
 * dsh-plugin-doctor —— DSH 插件体检工具
 *
 * 注册 `plugin_doctor` 工具：安装任何插件之前先体检——
 *  1. 仓库/包可访问性（404 直接拦下）
 *  2. bundle 声明（是否是可安装的 DSH profile bundle）
 *  3. peerDependencies 与本地 DSH 版本（cordis / dsh-tools / dsh-workflow 等）兼容性
 *     —— 重点拦截 rc 版本不匹配导致的启动崩溃
 *  4. 构建产物入口（main 指向的 lib 是否已提交）
 *
 * 输入：GitHub 仓库 URL、owner/repo、或 npm 包名。
 * 输出：verdict（ok / warn / danger）+ 逐项体检明细 + 安装建议。
 *
 * 零运行时依赖：semver 匹配为内置纯函数实现；网络走 ctx.web；本机版本走 ctx.fs。
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'

export const name = 'dsh-plugin-doctor'
export const inject = ['tools']

// ---------- 服务的最小结构化接口（避免引入额外类型依赖） ----------
interface FetchBody {
  kind?: string
  content?: string
}
interface FetchResult {
  statusCode: number
  body?: FetchBody
}
interface WebService {
  fetch(request: { url: string }, signal?: AbortSignal): Promise<FetchResult>
}
interface FsService {
  resolve(path: string): Promise<unknown>
  readText(target: unknown): Promise<string>
}

// ---------- semver 实现（纯 JS，零依赖，支持 ^ ~ >= <= > < = * 与多条件） ----------
interface Ver {
  maj: number
  min: number
  pat: number
  pre: string[]
}

function parseVersion(v: string): Ver | null {
  const s = String(v).trim().replace(/^v/, '')
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(s)
  if (!m) return null
  return { maj: Number(m[1]), min: Number(m[2]), pat: Number(m[3]), pre: m[4] ? m[4].split('.') : [] }
}

function cmpVer(a: Ver, b: Ver): number {
  if (a.maj !== b.maj) return a.maj - b.maj
  if (a.min !== b.min) return a.min - b.min
  if (a.pat !== b.pat) return a.pat - b.pat
  if (a.pre.length === 0 && b.pre.length === 0) return 0
  if (a.pre.length === 0) return 1 // 正式版 > 预发布
  if (b.pre.length === 0) return -1
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i]
    const y = b.pre[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    if (x === y) continue
    const xn = /^\d+$/.test(x)
    const yn = /^\d+$/.test(y)
    if (xn && yn) return Number(x) - Number(y)
    if (xn) return -1 // 数字标识符 < 字母标识符
    if (yn) return 1
    return x < y ? -1 : 1
  }
  return 0
}

interface Condition {
  min?: Ver
  max?: Ver
  minEx?: boolean
  maxEx?: boolean
  exact?: Ver
}

function parseCondition(cond: string): Condition | null {
  cond = cond.trim()
  if (!cond || cond === '*' || cond === 'x' || cond === 'X') return {}
  const m = /^(\^|~|>=|<=|>|<|=)?(.*)$/.exec(cond)
  if (!m) return null
  const op = m[1] || '='
  const ver = parseVersion(m[2])
  if (!ver) return null
  if (op === '=') return { exact: ver }
  if (op === '>') return { min: ver, minEx: true }
  if (op === '>=') return { min: ver }
  if (op === '<') return { max: ver, maxEx: true }
  if (op === '<=') return { max: ver }
  if (op === '^') {
    if (ver.maj > 0) return { min: ver, max: { maj: ver.maj + 1, min: 0, pat: 0, pre: [] } }
    if (ver.min > 0) return { min: ver, max: { maj: 0, min: ver.min + 1, pat: 0, pre: [] } }
    return { min: ver, max: { maj: 0, min: 0, pat: ver.pat + 1, pre: [] } }
  }
  if (op === '~') return { min: ver, max: { maj: ver.maj, min: ver.min + 1, pat: 0, pre: [] } }
  return null
}

function satisfies(versionStr: string, range: string): boolean {
  const v = parseVersion(versionStr)
  if (!v) return false
  const rangeStr = String(range || '').trim()
  if (!rangeStr || rangeStr === '*' || rangeStr === 'x' || rangeStr === 'X') return true
  const conds = rangeStr.split(/[\s,]+/).filter(Boolean)
  for (const raw of conds) {
    const c = parseCondition(raw)
    if (!c) return false
    if (c.exact) {
      if (cmpVer(v, c.exact) !== 0) return false
    } else {
      if (c.min) {
        const d = cmpVer(v, c.min)
        if (d < 0 || (c.minEx && d === 0)) return false
        // npm 规则：版本带 prerelease 且范围下限无 prerelease 时，需 > 下限才匹配
        if (v.pre.length > 0 && c.min.pre.length === 0 && d === 0) return false
      }
      if (c.max) {
        const d = cmpVer(v, c.max)
        if (d >= 0 || (c.maxEx && d === 0)) return false
      }
    }
  }
  return true
}

// ---------- 本机环境版本收集 ----------
const DSH_BASE = '/opt/homebrew/lib/node_modules/@deepseek-ai/dsh'
const KEY_PKGS = ['dsh-tools', 'dsh-workflow', 'dsh-base', 'dsh-web-app'] as const
const CORDIS_PATH = `${DSH_BASE}/node_modules/@deepseek-ai/cordis/package.json`

interface EnvInfo {
  dsh: string | null
  packages: Record<string, string>
  cordis: string | null
  source: 'fs' | 'unavailable'
}

async function readJsonFile(fs: FsService, path: string): Promise<Record<string, unknown> | null> {
  try {
    const target = await fs.resolve(path)
    const text = await fs.readText(target)
    return JSON.parse(text) as Record<string, unknown>
  } catch {
    return null
  }
}

async function collectEnv(fs: FsService): Promise<EnvInfo> {
  const env: EnvInfo = { dsh: null, packages: {}, cordis: null, source: 'fs' }
  const root = await readJsonFile(fs, `${DSH_BASE}/package.json`)
  if (root && typeof root.version === 'string') env.dsh = root.version
  for (const p of KEY_PKGS) {
    const pj = await readJsonFile(fs, `${DSH_BASE}/node_modules/@deepseek-ai/${p}/package.json`)
    if (pj && typeof pj.version === 'string') env.packages[p] = pj.version
  }
  const cj = await readJsonFile(fs, CORDIS_PATH)
  if (cj && typeof cj.version === 'string') env.cordis = cj.version
  if (!env.dsh) env.source = 'unavailable'
  return env
}

// ---------- 网络 fetch 包装 ----------
interface FetchOutcome {
  ok: boolean
  status: number
  text: string
  error?: string
}

async function fetchText(web: WebService, url: string, signal?: AbortSignal): Promise<FetchOutcome> {
  try {
    const res = await web.fetch({ url }, signal)
    if (res.statusCode >= 200 && res.statusCode < 300 && res.body && res.body.content) {
      return { ok: true, status: res.statusCode, text: res.body.content }
    }
    return { ok: false, status: res.statusCode, text: '' }
  } catch (e) {
    return { ok: false, status: 0, text: '', error: String((e as Error)?.message ?? e) }
  }
}

interface RawResult {
  branch: string
  text: string
}

async function fetchRaw(
  web: WebService,
  owner: string,
  repo: string,
  branch: string | null,
  path: string,
  signal?: AbortSignal,
): Promise<RawResult | null> {
  const branches = branch ? [branch] : ['main', 'master']
  for (const b of branches) {
    const r = await fetchText(web, `https://raw.githubusercontent.com/${owner}/${repo}/${b}/${path}`, signal)
    if (r.ok) return { branch: b, text: r.text }
  }
  return null
}

// ---------- 体检报告类型（type 别名：属性均为 JSON 安全值，满足 defineTool 的 JsonValue 约束） ----------
type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }

type PeerItem = {
  dep: string
  required: string
  installed: string
  ok: boolean | null
}

type CheckItem = {
  name: string
  status: 'pass' | 'warn' | 'fail' | 'skip'
  detail: string
  items?: PeerItem[]
}

type Report = {
  target: string
  verdict: 'ok' | 'warn' | 'danger'
  summary: string
  checks: CheckItem[]
  recommendation: string
}

// ---------- peer 兼容性检查 ----------
function peerInstalledVersion(env: EnvInfo, dep: string): string | null {
  if (dep === 'cordis') return env.cordis
  if (dep === '@deepseek-ai/dsh-tools' || dep === 'dsh-tools') return env.packages['dsh-tools'] ?? null
  if (dep === '@deepseek-ai/dsh-workflow' || dep === 'dsh-workflow') return env.packages['dsh-workflow'] ?? null
  if (dep === '@deepseek-ai/dsh-base') return env.packages['dsh-base'] ?? null
  if (dep === '@deepseek-ai/dsh-web-app') return env.packages['dsh-web-app'] ?? null
  return null
}

function checkPeers(env: EnvInfo, peers: Record<string, string>): CheckItem {
  const keys = Object.keys(peers)
  if (keys.length === 0) {
    return { name: 'peer 兼容性', status: 'pass', detail: '无 peerDependencies，无版本匹配风险' }
  }
  const items: PeerItem[] = []
  let bad = 0
  let unknown = 0
  for (const dep of keys) {
    const req = peers[dep]
    const installed = peerInstalledVersion(env, dep)
    if (installed === null) {
      unknown++
      items.push({ dep, required: req, installed: '本机未单独安装（可能由组合提供）', ok: null })
    } else if (satisfies(installed, req)) {
      items.push({ dep, required: req, installed, ok: true })
    } else {
      bad++
      items.push({ dep, required: req, installed, ok: false })
    }
  }
  const status: CheckItem['status'] = bad > 0 ? 'fail' : unknown > 0 ? 'warn' : 'pass'
  return {
    name: 'peer 兼容性',
    status,
    detail:
      bad > 0
        ? `${bad} 个 peer 依赖与本地版本不匹配（rc 不匹配风险！）`
        : unknown > 0
          ? `${unknown} 个 peer 本地未单独安装，需确认组合提供`
          : '全部 peer 依赖与本地版本匹配',
    items,
  }
}

// ---------- 主检查流程 ----------
async function check(target: string, web: WebService, fs: FsService, signal?: AbortSignal): Promise<Report> {
  // 解析输入
  let owner: string | null = null
  let repo: string | null = null
  let npmName: string | null = null
  const gh = /github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)/.exec(target)
  const gh2 = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(target)
  if (gh) {
    owner = gh[1]
    repo = gh[2]
  } else if (gh2) {
    owner = gh2[1]
    repo = gh2[2]
  } else if (/^@?[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)?$/.test(target)) {
    npmName = target
  }

  const checks: CheckItem[] = []
  const env = await collectEnv(fs)

  if (owner && repo) {
    // 1) 仓库可访问
    const page = await fetchText(web, `https://github.com/${owner}/${repo}`, signal)
    if (page.ok) {
      checks.push({ name: '仓库可访问', status: 'pass', detail: `github.com/${owner}/${repo} 可访问` })
    } else {
      checks.push({
        name: '仓库可访问',
        status: 'fail',
        detail: `HTTP ${page.status || '无响应'} —— 仓库不存在或未公开`,
      })
      return {
        target,
        verdict: 'danger',
        summary: '仓库打不开：可能未发布或需要组织权限',
        checks,
        recommendation: '不要安装。若确有此插件，可能是 dsh-external 内部仓库，等作者公开后再装。',
      }
    }

    // 2) package.json + bundle 声明
    const pkg = await fetchRaw(web, owner, repo, null, 'package.json', signal)
    if (!pkg) {
      checks.push({ name: 'package.json', status: 'fail', detail: '仓库根目录没有 package.json（main/master 都没有）' })
      return { target, verdict: 'danger', summary: '不是可安装的 npm 包结构', checks, recommendation: '不要安装。' }
    }
    let meta: Record<string, any> | null = null
    try {
      meta = JSON.parse(pkg.text) as Record<string, any>
    } catch {
      meta = null
    }
    if (!meta) {
      checks.push({ name: 'package.json 解析', status: 'fail', detail: 'package.json 存在但无法解析为 JSON' })
      return { target, verdict: 'danger', summary: '包元数据损坏', checks, recommendation: '不要安装。' }
    }

    const bundle = meta.dsh && meta.dsh.bundle && meta.dsh.bundle.patch
    checks.push({
      name: 'bundle 声明',
      status: bundle ? 'pass' : 'warn',
      detail: bundle
        ? `声明了 dsh.bundle.patch (${bundle})，可作为 profile bundle 安装`
        : '未声明 dsh.bundle.patch —— 可能不是官方 bundle 格式（仍可尝试 file:/git: 安装）',
    })

    // 3) peer 兼容性
    checks.push(checkPeers(env, meta.peerDependencies ?? {}))

    // 4) 构建产物入口
    const main = typeof meta.main === 'string' ? meta.main : null
    if (main) {
      const m = await fetchRaw(web, owner, repo, pkg.branch, main, signal)
      checks.push({
        name: '构建产物入口',
        status: m ? 'pass' : 'warn',
        detail: m
          ? `main (${main}) 已在仓库中，安装后可直接运行`
          : `main 指向 ${main} 但仓库里没有该文件 —— 可能需要在本地构建`,
      })
    } else {
      checks.push({ name: '构建产物入口', status: 'skip', detail: '未声明 main 字段' })
    }
  } else if (npmName) {
    // npm 包检查
    const res = await fetchText(web, `https://registry.npmjs.org/${encodeURIComponent(npmName)}`, signal)
    if (!res.ok) {
      checks.push({ name: 'npm 包', status: 'fail', detail: `registry 返回 HTTP ${res.status} —— 包不存在` })
      return { target, verdict: 'danger', summary: 'npm 上找不到这个包', checks, recommendation: '不要安装。' }
    }
    let meta: Record<string, any> | null = null
    try {
      meta = JSON.parse(res.text) as Record<string, any>
    } catch {
      meta = null
    }
    if (!meta) {
      checks.push({ name: 'npm 元数据', status: 'fail', detail: '无法解析 registry 响应' })
      return { target, verdict: 'danger', summary: 'npm 元数据解析失败', checks, recommendation: '不要安装。' }
    }
    const latest = meta['dist-tags'] && meta['dist-tags'].latest
    const versions = meta.versions ?? {}
    const ver = (latest ? versions[latest] : undefined) ?? Object.values(versions)[0]
    checks.push({ name: 'npm 包存在', status: 'pass', detail: `${npmName}@${latest ?? '?'} 存在` })
    if (ver) {
      const bundle = ver.dsh && ver.dsh.bundle && ver.dsh.bundle.patch
      checks.push({
        name: 'bundle 声明',
        status: bundle ? 'pass' : 'warn',
        detail: bundle ? '声明了 dsh.bundle.patch' : '未声明 dsh.bundle.patch（可能不是 DSH bundle）',
      })
      checks.push(checkPeers(env, ver.peerDependencies ?? {}))
    }
  } else {
    checks.push({ name: '输入', status: 'fail', detail: '无法识别输入格式：需要 GitHub URL、owner/repo 或 npm 包名' })
    return {
      target,
      verdict: 'danger',
      summary: '输入格式无法识别',
      checks,
      recommendation: '请提供 github.com/owner/repo、owner/repo 或 npm 包名。',
    }
  }

  // 汇总 verdict
  let verdict: Report['verdict'] = 'ok'
  for (const c of checks) {
    if (c.status === 'fail') {
      verdict = 'danger'
      break
    }
    if (c.status === 'warn' && verdict === 'ok') verdict = 'warn'
  }
  const recommendation =
    verdict === 'danger'
      ? '不要安装：存在不兼容项，装进去可能导致启动崩溃。等插件更新适配后再装。'
      : verdict === 'warn'
        ? '可以尝试，但注意风险项：确认组合提供缺失的 peer，或确认 bundle 格式后手动安装。'
        : '可以安装。'
  checks.unshift({
    name: '本地环境',
    status: env.source === 'unavailable' ? 'warn' : 'pass',
    detail:
      env.source === 'unavailable'
        ? '未能读取本机 DSH 版本（fs 不可用）'
        : `DSH ${env.dsh} · cordis ${env.cordis} · dsh-tools ${env.packages['dsh-tools'] ?? '?'} · dsh-workflow ${env.packages['dsh-workflow'] ?? '?'}`,
  })
  return {
    target,
    verdict,
    summary: verdict === 'ok' ? '体检通过，可以安装' : verdict === 'warn' ? '有风险项，安装需谨慎' : '体检不通过，不要安装',
    checks,
    recommendation,
  }
}

// ---------- 插件入口 ----------
export function apply(ctx: Context): void {
  const web = ctx.get('web') as WebService | undefined
  const fs = ctx.get('fs') as FsService | undefined
  if (web === undefined || fs === undefined) {
    ctx.logger?.warn?.('plugin-doctor: web 或 fs 服务不可用，工具未注册')
    return
  }

  ctx.tools.register(
    defineTool({
      name: 'plugin_doctor',
      description:
        '安装 DSH 插件前的“体检”工具：检查目标插件的仓库/包可访问性、bundle 声明、peerDependencies 与本地 DSH 版本（cordis/dsh-tools/dsh-workflow 等）的兼容性、构建产物是否齐全，输出 verdict（ok/warn/danger）。装任何插件之前先用它检查，避免 rc 版本不匹配导致启动崩溃。输入：GitHub 仓库 URL、owner/repo、或 npm 包名。',
      parameters: {
        target: {
          type: 'string',
          required: true,
          description: '要检查的插件来源：https://github.com/owner/repo、owner/repo、或 npm 包名（@scope/name）',
        },
      },
      output: {
        schema: { type: 'json' },
        render: (_args: unknown, value: unknown) => [
          { type: 'text' as const, text: JSON.stringify(value, null, 2) },
        ],
      },
      async execute(args: { target?: unknown }, exec: { signal?: AbortSignal }) {
        return check(String(args.target ?? '').trim(), web, fs, exec?.signal)
      },
    }),
  )
  ctx.logger?.info?.('plugin-doctor: plugin_doctor 工具已注册')
}
