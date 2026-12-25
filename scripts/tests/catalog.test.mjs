/**
 * 内置目录（public/catalog.json + public/skills/*.zip）与后端降级链路的回归测试
 * ---------------------------------------------------------------------------
 * 背景：2026-12-25 发现线上共用的 Supabase 项目域名 NXDOMAIN —— 站点打开就是
 * 「网络连接失败」。于是构建期从 supabase/seed-ui/*.sql 生成一份内置目录，
 * 后端连不上时页面降级到它（见 src/lib/skills-api.js 的 readOrFallback）。
 *
 * 这里钉住四件事：
 *   1. 生成器从 SQL 解析出来的 42 条记录，包体 sha256 必须等于 hash
 *      （否则下载下来的 zip 和库里的 hash 对不上，去重/校验全乱）；
 *   2. frontend-design 在里面，且是「中文 frontmatter + 正文原样」；
 *   3. 静态 zip 与 catalog 里的包体逐字节一致；
 *   4. 后端 RPC 连不上时 listSkills 降级到内置目录、publishSkill 明确报 backend_down
 *      （不能假装发布成功）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { createSsrServer, ROOT } from './_ssr.mjs'

const GEN = path.join(ROOT, 'scripts', 'gen-catalog.mjs')
const CATALOG = path.join(ROOT, 'public', 'catalog.json')
const ZIPS = path.join(ROOT, 'public', 'skills')

function build() {
  execFileSync(process.execPath, [GEN], { stdio: 'pipe' })
  return JSON.parse(readFileSync(CATALOG, 'utf8'))
}

test('内置目录：42 条、slug 唯一、hash 与包体一致、每个包都是 zip', () => {
  const cat = build()
  assert.equal(cat.length, 42)
  assert.equal(new Set(cat.map((s) => s.slug)).size, 42)
  for (const s of cat) {
    const raw = Buffer.from(s.bundle_b64, 'base64')
    assert.equal(raw.subarray(0, 2).toString(), 'PK', `${s.slug} 不是 zip`)
    assert.equal(createHash('sha256').update(raw).digest('hex'), s.hash, `${s.slug} 的 hash 对不上`)
  }
})

test('内置目录里 frontend-design 是最新上游正文 + 中文 frontmatter', () => {
  const cat = build()
  const fd = cat.find((s) => s.slug === 'frontend-design')
  assert.ok(fd, 'frontend-design 必须在内置目录里')
  assert.equal(fd.category, 'ui')
  assert.equal(fd.author, 'Anthropic')
  assert.equal(fd.license, 'Apache-2.0')
  assert.ok(fd.readme.startsWith('---\n'), 'readme 应带 frontmatter')
  assert.ok(fd.readme.includes('name: "frontend-design"'))
  assert.ok(fd.readme.includes('# Frontend Design'), '正文必须是上游原文')
  assert.ok(fd.files.some((f) => f.path === 'ATTRIBUTION.md'), '要有 ATTRIBUTION.md')
  assert.ok(fd.files.some((f) => f.path === 'LICENSE'), '要有 LICENSE')
})

test('静态 zip 与 catalog 包体逐字节一致', () => {
  const cat = build()
  for (const s of cat) {
    const raw = Buffer.from(s.bundle_b64, 'base64')
    const zip = readFileSync(path.join(ZIPS, `${s.slug}.zip`))
    assert.equal(createHash('sha256').update(zip).digest('hex'), s.hash, `${s.slug}.zip 与 hash 不一致`)
    assert.equal(zip.length, raw.length)
    assert.ok(statSync(path.join(ZIPS, `${s.slug}.zip`)).size > 100)
  }
})

test('两个安装脚本都有「后端不可用时改取站点静态包」的兜底', () => {
  const sh = readFileSync(path.join(ROOT, 'scripts', 'install-sh.tpl'), 'utf8')
  const ps1 = readFileSync(path.join(ROOT, 'scripts', 'install-ps1.tpl'), 'utf8')
  assert.ok(sh.includes('$SITE/skills/$SLUG.zip'), 'install.sh 兜底 URL 不见了')
  assert.ok(ps1.includes('${Site}/skills/${Slug}.zip'), 'install.ps1 兜底 URL 不见了')
})

test('后端连不上时：listSkills 降级到内置目录，publishSkill 报 backend_down', async () => {
  const cat = build()
  // CI 上没有 .env.local（已 gitignore）—— 自己给一份假端点，让 READY 为真。
  // 进程环境变量优先级高于 .env.local，本地也一样生效。
  const prevUrl = process.env.VITE_SUPABASE_URL
  const prevKey = process.env.VITE_SUPABASE_ANON_KEY
  process.env.VITE_SUPABASE_URL = 'https://fake.supabase.co'
  process.env.VITE_SUPABASE_ANON_KEY = 'fake-anon-key'
  const server = await createSsrServer()
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url).endsWith('catalog.json')) {
      return { ok: true, json: async () => cat }
    }
    // 模拟 DNS 解析失败（浏览器里就是 Failed to fetch）
    throw new TypeError('fetch failed')
  }
  try {
    const api = await server.ssrLoadModule('/src/lib/skills-api.js')
    assert.equal(api.READY, true, '本测试需要 READY 为真（上面已注入假端点）')
    assert.equal(api.fallbackActive.value, false)

    const r = await api.listSkills({ limit: 100 })
    assert.equal(r.total, 42, '降级后应列出内置目录的 42 个技能')
    assert.ok(r.items.some((s) => s.slug === 'frontend-design'), '列表里要有 frontend-design')
    assert.equal(api.fallbackActive.value, true, '降级后 fallbackActive 要亮起来')

    const detail = await api.getSkill('frontend-design')
    assert.ok(detail && detail.readme.includes('# Frontend Design'))

    await assert.rejects(
      () => api.publishSkill({ name: 'x', description: '', tags: [], files: [], bundle: new Uint8Array() }),
      (e) => e.code === 'backend_down',
      '后端不可用时上传必须明确失败，不能假装发布成功',
    )
    await assert.rejects(
      () => api.adminCheck('whatever'),
      (e) => e.code === 'backend_down',
    )
  } finally {
    globalThis.fetch = realFetch
    await server.close()
    if (prevUrl === undefined) delete process.env.VITE_SUPABASE_URL
    else process.env.VITE_SUPABASE_URL = prevUrl
    if (prevKey === undefined) delete process.env.VITE_SUPABASE_ANON_KEY
    else process.env.VITE_SUPABASE_ANON_KEY = prevKey
  }
})
