/**
 * 技能数据门面
 * ---------------------------------------------------------------------------
 * 上层（页面）只认这一层，不关心后端是 Supabase 还是本地演示。
 * 每个方法都做同一件事：READY → 打 RPC；否则 → 走 localStore 并留痕。
 *
 * 还有一种情况：READY 但**后端连不上**（域名解析不了 / 5xx / 函数不存在）。
 * 这时读操作降级到 localStore（里面含内置目录），写操作（上传 / 站主删除）
 * 明确报 backend_down —— 不假装发布成功。降级状态放在 fallbackActive 里，
 * 页面横幅据此提示（见 LocalModeBanner）。
 */
import { ref } from 'vue'
import { READY, rpc, SkillError, warnLocalMode } from './supabase'
import * as local from './localStore'
import { fromBase64, toBase64 } from './parseSkill'

export { READY, SkillError }

/** 后端已被判定为不可用（当前会话内）。只用于界面提示与拦截写操作 */
export const fallbackActive = ref(false)

let fallbackWarned = false

/** 哪些错误算「后端不可用」——参数错 / 限流 / 没找到不算，那些是正常业务失败 */
export function isBackendDown(e) {
  if (!(e instanceof SkillError)) return false
  return (
    e.code === 'network' ||
    e.code === 'timeout' ||
    e.code === 'server' ||
    e.code === 'http_404' ||
    /^http_5\d\d$/.test(e.code)
  )
}

function markFallback(e) {
  fallbackActive.value = true
  // 降级期间页面上只保留真实入库过的内置目录，不混入本地演示种子
  local.useCatalogOnly()
  if (fallbackWarned) return
  fallbackWarned = true
  console.warn(
    `[jerry-skills] 后端暂时不可用（${e?.code || e?.message || 'network'}），` +
      '已降级到内置目录：可以浏览 / 下载 / 安装，上传与站主删除暂不可用，' +
      '下载量、安装量与评分只记在这台浏览器里。',
  )
}

/**
 * 读操作的统一包装：先打 RPC，后端不可用就降级到 localStore。
 * 不做「已降级就直接走本地」的短路 —— 每次都先试一下 RPC，后端恢复后下一次请求自动切回。
 */
async function readOrFallback(callRpc, fallback) {
  if (!READY) {
    warnLocalMode()
    return fallback()
  }
  try {
    return await callRpc()
  } catch (e) {
    if (!isBackendDown(e)) throw e
    markFallback(e)
    return fallback()
  }
}

/** 列表。返回 { total, items } */
export async function listSkills({ q = '', category = 'all', sort = 'new', limit = 24, offset = 0 } = {}) {
  const args = { q, category, sort, limit, offset }
  return readOrFallback(
    async () => {
      const d = await rpc('list_skills', {
        p_query: q,
        p_category: category,
        p_sort: sort,
        p_limit: limit,
        p_offset: offset,
      })
      return { total: Number(d.total) || 0, items: Array.isArray(d.items) ? d.items : [] }
    },
    () => local.localList(args),
  )
}

/** 详情（含 readme 与文件表，**不含** zip 体积） */
export async function getSkill(slug) {
  return readOrFallback(
    async () => {
      const d = await rpc('get_skill', { p_slug: slug })
      return d.skill || null
    },
    () => local.localGet(slug),
  )
}

/**
 * 发布。`skill` 是 parseSkill() 的产物（带 bundle: Uint8Array）。
 * 返回 { slug, code }，code ∈ created | exists。
 *
 * ⚠️ 后端不可用时**不能**降级到本地存储 —— 那会让用户以为发出去了，
 *    实际只有自己浏览器看得到（这正是本项目最忌讳的「静默假成功」）。
 */
export async function publishSkill(skill) {
  if (!READY) {
    warnLocalMode()
    return local.localPublish(skill)
  }
  if (fallbackActive.value) throw new SkillError('backend_down')

  const payload = {
    name: skill.name,
    description: skill.description,
    category: skill.category || 'other',
    tags: skill.tags || [],
    version: skill.version,
    license: skill.license,
    author: skill.author,
    readme: skill.readme,
    files: skill.files,
    file_count: skill.fileCount,
    total_bytes: skill.totalBytes,
    hash: skill.hash,
    bundle_b64: toBase64(skill.bundle),
  }

  try {
    const d = await rpc('publish_skill', { p_payload: payload }, { timeout: 60000 })
    return { slug: d.slug, code: d.code }
  } catch (e) {
    if (isBackendDown(e)) {
      markFallback(e)
      throw new SkillError('backend_down')
    }
    throw e
  }
}

/** 下载。返回 { filename, bytes, downloads }，并把下载量 +1 */
export async function downloadSkill(slug) {
  return readOrFallback(
    async () => {
      const d = await rpc('download_skill', { p_slug: slug }, { timeout: 60000 })
      return { filename: d.filename || `${slug}.zip`, bytes: fromBase64(d.bundle_b64), downloads: d.downloads }
    },
    () => local.localDownload(slug),
  )
}

/** 记一次「安装」（点了复制安装命令 / 走了 agent 安装）。返回 { installs } */
export async function registerInstall(slug) {
  return readOrFallback(
    async () => {
      const d = await rpc('register_install', { p_slug: slug })
      return { installs: d.installs }
    },
    () => local.localInstall(slug),
  )
}

/**
 * 打分 / 改分。返回 { my_score, rating_avg, rating_count }。
 *
 * 「一人一票」：同一个 IP 对同一个技能只有一票，再打一次是**改分**不是加票
 * （服务端靠主键 (slug, ip) + on conflict do update，见 003-ratings.sql）。
 * 所以这里**不需要**「我打过分了吗」的前置判断 —— 直接打，服务端会覆盖，
 * 而且会把覆盖之后的平均分一起回来，省一次往返。
 */
export async function rateSkill(slug, score) {
  return readOrFallback(
    async () => {
      const d = await rpc('rate_skill', { p_slug: slug, p_score: score })
      return { my_score: d.my_score, rating_avg: d.rating_avg, rating_count: d.rating_count }
    },
    () => local.localRate(slug, score),
  )
}

/* -------------------------------------------------------------- 站主专属 */

/**
 * 校验管理口令。通过 = 解锁。
 *
 * 单独一次往返，是为了让界面在**输入的那一刻**就能说「口令不对」，
 * 而不是等站主点完「确认删除」才发现 —— 那时技能已经删了一半的确认流程，
 * 体验上会很别扭。
 *
 * ⚠️ 参数名 `p_token` 必须和 SQL 函数签名一致：PostgREST 按**名字**匹配，
 *    写错是 404（不是 400），而且会表现为「口令怎么都不对」这种误导性症状。
 */
export async function adminCheck(token) {
  if (!READY) {
    warnLocalMode()
    return local.localAdminCheck(token)
  }
  if (fallbackActive.value) throw new SkillError('backend_down')
  try {
    await rpc('skill_admin_check', { p_token: token })
    return true
  } catch (e) {
    if (isBackendDown(e)) {
      markFallback(e)
      throw new SkillError('backend_down')
    }
    throw e
  }
}

/** 删除技能（站主专属，硬删 + 服务端留回收站）。返回 { slug, name } */
export async function adminDelete(slug, token) {
  if (!READY) {
    warnLocalMode()
    return local.localAdminDelete(slug, token)
  }
  if (fallbackActive.value) throw new SkillError('backend_down')
  try {
    const d = await rpc('skill_admin_delete', { p_slug: slug, p_token: token }, { timeout: 30000 })
    return { slug: d.slug, name: d.name }
  } catch (e) {
    if (isBackendDown(e)) {
      markFallback(e)
      throw new SkillError('backend_down')
    }
    throw e
  }
}

/* ------------------------------------------------------------------ 工具 */

/** 触发浏览器下载 */
export function saveBlob(filename, bytes) {
  const blob = new Blob([bytes], { type: 'application/zip' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  // 交给浏览器读完再释放，立即 revoke 在部分浏览器上会导致下载失败
  setTimeout(() => URL.revokeObjectURL(url), 4000)
}

/** 复制到剪贴板（带降级：非 https / 老浏览器上 clipboard API 不可用） */
export async function copyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    /* 落到降级分支 */
  }
  try {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand('copy')
    ta.remove()
    return ok
  } catch {
    return false
  }
}

/**
 * 错误文案映射。按 code 查表，不做字符串匹配 ——
 * 后者遇到后端改文案就静默失效（主站留言板踩过）。
 */
const ERROR_TEXT = {
  not_configured: '后端未配置，当前处于本地演示模式。',
  backend_down: '后端暂时不可用（连接不上数据库），上传与删除暂不可用；内置目录里的技能仍可浏览、下载和安装。',
  network: '网络连接失败，请检查网络后重试。',
  timeout: '请求超时，可能是技能包较大，请重试。',
  rate_limited: '上传太频繁了，请过一会儿再试。',
  too_large: '技能包超过大小上限。',
  too_many_files: '文件数超过上限。',
  missing_skill_md: '技能包里没有 SKILL.md。',
  invalid_payload: '提交的数据不完整或格式不对。',
  name_taken: '同名技能已存在，请改个名字。',
  not_found: '没有找到这个技能。',
  rating_range: '评分只能是 1~5 星。',
  unauthorized: '管理口令不对。',
  /** 站主专属的限流文案 —— 和「上传太频繁」是两件事，不能共用一句 */
  admin_rate_limited: '口令试错的次数太多了，请过 1 小时再试（或在 Supabase 里重跑 set-admin-token.sql 解锁）。',
  server: '服务器开小差了，请稍后重试。',
  http_400: '请求参数有误（可能是前后端版本不一致）。',
  http_404: '接口不存在（多半是数据库函数还没部署）。',
}

/**
 * 错误 → 文案。按 code 查表，不做字符串匹配 ——
 * 后者遇到后端改文案就静默失效（主站留言板踩过）。
 *
 * `admin: true` 时 rate_limited 换成站主视角的说明：同一个 code 在「上传」和
 * 「试口令」两个场景下该说的话完全不同，共用一句会让人以为是上传出了问题。
 */
export function errorText(e, { admin = false } = {}) {
  if (e instanceof SkillError) {
    if (admin && e.code === 'rate_limited') return ERROR_TEXT.admin_rate_limited
    return ERROR_TEXT[e.code] || `出错了（${e.code}）`
  }
  const m = String(e?.message || '')
  if (m.includes('Failed to fetch') || m.includes('NetworkError')) return ERROR_TEXT.network
  return '出错了，请稍后重试。'
}
