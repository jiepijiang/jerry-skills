/**
 * 从 supabase/seed-ui/*.sql 生成站点的「内置目录」静态产物
 * ---------------------------------------------------------------------------
 * 为什么要有这个：2026-12-25 发现线上共用的 Supabase 项目（swdnendmdmcyqnnjzytv）
 * 已经连 DNS 都解析不到了（NXDOMAIN）—— 站点一打开就是「网络连接失败」，0 个技能。
 * 数据库恢复之前，页面至少得能浏览 / 下载 / 安装已经入库的那 42 个 UI 技能。
 *
 * 数据来源是**仓库里已经提交的** 7 份 seed SQL（它们是那 42 个包的完整快照：
 * readme / files / bundle_b64 / hash 都在里面），所以构建期直接从 SQL 解析，
 * 不再另存一份 JSON —— 免得哪天两边漂移。
 *
 * 产物（都已 gitignore，和 install.sh 一样是构建期产物）：
 *   public/catalog.json        42 条技能记录（不含 status）
 *   public/skills/<slug>.zip   每个包一份 zip，给 install.sh / install.ps1 兜底下载用
 *
 * 运行时机：package.json 的 predev / prebuild（npm 会自动跑 pre* 钩子）。
 */
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SQL_DIR = path.join(ROOT, 'supabase', 'seed-ui')
const OUT_JSON = path.join(ROOT, 'public', 'catalog.json')
const OUT_ZIP_DIR = path.join(ROOT, 'public', 'skills')

/** 42 个 UI 技能入库的时间（2026-10-13 在 SQL Editor 手跑）—— 列表「最新」排序要用 */
const SEED_CREATED_AT = '2026-10-13T00:00:00.000Z'

/**
 * 把一份 seed SQL 里的所有 insert 语句解析成记录。
 *
 * SQL 是 gen-sql.mjs 生成的固定格式，但这里**不按行/正则硬切**，而是老老实实
 * 扫一遍字面量（单引号、美元引用、array[...]、数字），否则 readme 里出现个
 * 逗号/括号就会切歪。字段顺序见 gen-sql.mjs 的 stmt()。
 */
function parseSeedSql(sql) {
  const records = []
  const HEAD = /insert into public\.skills\s*\([^)]*\)\s*values\s*\(/g
  let m
  while ((m = HEAD.exec(sql))) {
    let i = m.index + m[0].length
    const fields = []
    const n = sql.length

    const skipWs = () => {
      while (i < n && /\s/.test(sql[i])) i++
    }

    const readString = () => {
      if (sql[i] !== "'") throw new Error(`位置 ${i} 期望单引号字符串`)
      i++
      let out = ''
      while (i < n) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            out += "'"
            i += 2
            continue
          }
          i++
          return out
        }
        out += sql[i++]
      }
      throw new Error('字符串没有闭合')
    }

    const readDollar = () => {
      const end = sql.indexOf('$', i + 1)
      if (end < 0) throw new Error(`位置 ${i} 美元引用标签没闭合`)
      const tag = sql.slice(i, end + 1) // 例如 $md$
      const start = end + 1
      const close = sql.indexOf(tag, start)
      if (close < 0) throw new Error(`美元引用 ${tag} 没有闭合`)
      i = close + tag.length
      return sql.slice(start, close)
    }

    // 读一个值，直到遇到当前层的逗号或右括号
    const readValue = () => {
      skipWs()
      if (sql[i] === "'") {
        const s = readString()
        // files 那一列是 '[...]'::jsonb，后面的类型转换要吃掉
        if (sql.startsWith('::jsonb', i)) i += '::jsonb'.length
        return s
      }
      if (sql[i] === '$') return readDollar()
      if (sql.startsWith('array[', i)) {
        i += 'array['.length
        const arr = []
        for (;;) {
          skipWs()
          if (sql[i] === ']') {
            i++
            break
          }
          arr.push(readString())
          skipWs()
          if (sql[i] === ',') i++
        }
        const cast = sql.indexOf('::text[]', i)
        if (cast !== i) throw new Error('array 后面不是 ::text[]')
        i += '::text[]'.length
        return arr
      }
      const num = /^-?\d+(\.\d+)?/.exec(sql.slice(i, i + 32))
      if (num) {
        i += num[0].length
        return Number(num[0])
      }
      throw new Error(`位置 ${i} 不认识的值：${JSON.stringify(sql.slice(i, i + 30))}`)
    }

    for (;;) {
      fields.push(readValue())
      skipWs()
      if (sql[i] === ',') {
        i++
        continue
      }
      if (sql[i] === ')') {
        i++
        break
      }
      throw new Error(`位置 ${i} 期望 , 或 )，实际是 ${JSON.stringify(sql.slice(i, i + 20))}`)
    }

    const COLS = [
      'slug', 'name', 'description', 'category', 'tags', 'version', 'license', 'author',
      'readme', 'files', 'file_count', 'total_bytes', 'hash', 'bundle_b64', 'status',
    ]
    if (fields.length !== COLS.length) {
      throw new Error(`字段数不对：期望 ${COLS.length}，实际 ${fields.length}`)
    }
    const rec = Object.fromEntries(COLS.map((c, k) => [c, fields[k]]))
    rec.files = JSON.parse(rec.files)
    records.push(rec)
  }
  return records
}

const sqlFiles = readdirSync(SQL_DIR)
  .filter((f) => /^0\d-.+\.sql$/.test(f))
  .sort()

if (!sqlFiles.length) throw new Error('supabase/seed-ui 下没找到 0x-*.sql')

const all = []
for (const f of sqlFiles) {
  all.push(...parseSeedSql(readFileSync(path.join(SQL_DIR, f), 'utf8')))
}

// ---- 自检：数量、唯一性、hash 与包体一致（不然下载下来的 zip 和库里的 hash 对不上） ----
if (all.length !== 42) throw new Error(`期望 42 条，实际解析出 ${all.length} 条`)
const seen = new Set()
for (const r of all) {
  if (seen.has(r.slug)) throw new Error(`slug 重复：${r.slug}`)
  seen.add(r.slug)
  const raw = Buffer.from(r.bundle_b64, 'base64')
  const h = createHash('sha256').update(raw).digest('hex')
  if (h !== r.hash) throw new Error(`${r.slug} 的 hash 与包体不符（${h} ≠ ${r.hash}）`)
  if (raw.subarray(0, 2).toString() !== 'PK') throw new Error(`${r.slug} 的包体不是 zip`)
}

// ---- 写 catalog.json（不含 status，补一个固定上传时间给「最新」排序用） ----
const catalog = all.map(({ status, ...rest }) => ({ ...rest, created_at: SEED_CREATED_AT }))
mkdirSync(path.dirname(OUT_JSON), { recursive: true })
writeFileSync(OUT_JSON, JSON.stringify(catalog))

// ---- 写 public/skills/<slug>.zip（install 脚本兜底下载用） ----
mkdirSync(OUT_ZIP_DIR, { recursive: true })
for (const r of all) {
  writeFileSync(path.join(OUT_ZIP_DIR, `${r.slug}.zip`), Buffer.from(r.bundle_b64, 'base64'))
}

const kb = (Buffer.byteLength(readFileSync(OUT_JSON)) / 1024).toFixed(0)
console.log(`[catalog] ${catalog.length} 个技能 → public/catalog.json（${kb} KB）+ public/skills/*.zip`)
