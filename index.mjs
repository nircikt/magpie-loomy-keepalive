// magpie-loomy-keepalive —— 讯飞 Loomy provider 保活 + 登录标记自愈
//
// 两件事，都只在 magpie 自己「写错」的时候动手，且都基于读到的原文做最小替换。
//
//  Ⓐ providers.json：magpie 宿主在插件增删改 / 重启时会把无关 provider 置 off
//     （陷阱 #6/#45），讯飞 Loomy 因此反复 switched off，网关层直接 404/502。
//     实测（2026-12-04）：网关**实时监听** providers.json —— 手动加 "off": true 后
//     2 秒既回 404，删掉字段即恢复 200，全程无需重启。
//
//  Ⓑ logins.json：插件只要有**一次**上游请求拿到登录失效业务码，就回 signIn:"expired"，
//     magpie 随即把该账号记录写成带
//       "lapsed": "<user>'s 讯飞 Loomy sign-in has expired — sign in again"
//     并往 app.log 打 "sign-in alert: lapsed"。这个标记**粘住不会自己消失**：
//     之后每次请求都成功（signIn:"kept"）也不清，卡片一直红着。
//     实测（2026-12-08）：lapsed 于 01:20:59 写入，03:01 同一 token 直连
//     /api/v1/points/balance 回 code=000000、余额有效，并发 8 发全 000000
//     ⇒ 凭据是好的，是「一次上游抖动 + magpie 不复位」造成的误报。
//     所以：**只有 lapsed 存在时**才拿真实 session 探一次余额，上游明确回 000000
//     才删 lapsed，并顺手删 signin-alerts.json 里那条 "<provider>|<user>|gone"
//     去重键（不删的话下次真过期不会再告警）。探不通 / 非 000000 一律不动。
//
// 安全边界（硬性约束）：
//   - 只碰 loomy 自己：providers.json 里 loomy 的 off、logins.json 里 plugin:loomy
//     记录的 lapsed、signin-alerts.json 里 loomy 的那一个键；
//     其它 provider / 账号 / 键绝不修改；
//   - 全部基于原文最小替换，不重新序列化整个文件（避免格式漂移与字段重排）；
//   - 内容没变绝不写（幂等），单次写入 tmp + rename 原子；
//   - 删 lapsed 的前置条件：上游明确回业务码 000000。网络错误、超时、其它码都不写；
//   - 探测有节流：同一条 lapsed 内容 10 分钟内最多探一次（上游挂了不会每 5 秒打一次）；
//   - **绝不写 plugin-auth.json** —— 凭据本体只读。

import { readFileSync, writeFileSync, renameSync, existsSync } from "node:fs"
import { join, dirname } from "node:path"
import { homedir } from "node:os"

const PROVIDER_ID = "loomy"
const LOGIN_AGENT = "plugin:loomy"
const POLL_MS = 5000
const PROBE_TIMEOUT_MS = 12_000
const PROBE_RETRY_MS = 10 * 60_000

/** magpie 配置目录：环境变量优先，其次已验证的真实路径（按存在性探测）。 */
function settingsDir() {
  const explicit = String(process.env.MAGPIE_CONFIG_DIR ?? "").trim()
  if (explicit) return explicit
  const home = homedir()
  const candidates =
    process.platform === "win32"
      ? [
          // 本机实测（2026-12-04）：magpie 的配置在 ~/.config/magpie（junction →
          // D:\DSH NEXT\0\01-magpie），标准 %APPDATA%\magpie 反而不存在。
          join(home, ".config", "magpie"),
          join(process.env.APPDATA || join(home, "AppData", "Roaming"), "magpie"),
        ]
      : [
          join(process.env.XDG_CONFIG_HOME || join(home, ".config"), "magpie"),
          join(home, ".config", "magpie"),
        ]
  for (const dir of candidates) {
    try {
      if (existsSync(join(dir, "providers.json"))) return dir
    } catch {
      // 探测失败继续下一个
    }
  }
  return candidates[0]
}

function providersPath() {
  return join(settingsDir(), "providers.json")
}

function loginsPath() {
  return join(settingsDir(), "logins.json")
}

function authPath() {
  return join(settingsDir(), "plugin-auth.json")
}

function signinAlertsPath() {
  return join(settingsDir(), "signin-alerts.json")
}

function balanceUrl() {
  const base = String(process.env.LOOMY_API_BASE ?? "https://loomyad.xunfei.cn").replace(/\/+$/, "")
  return `${base}/api/v1/points/balance`
}

function escapeRe(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/**
 * 从 providers.json 原文里找出 loomy 条目的 off 字段状态。
 * 返回 { path: 起止位置, hasOff: boolean } 或 null（找不到/解析不了）。
 * 用正则定位而不是 JSON.parse 再 stringify —— 保证写回时不重排整个文件。
 */
function locateLoomyOff(text) {
  // 逐个 provider 对象扫描：从 '"id": "loomy"' 所在对象起，到下一个顶层 "},"
  // 结构稳定（magpie 自己写回的格式），对象内字段顺序无保证，所以直接在该对象
  // 的文本块里找 "off": true。
  const idNeedle = `"id": "${PROVIDER_ID}"`
  const idIdx = text.indexOf(idNeedle)
  if (idIdx === -1) return null
  // 对象起点：从 idIdx 往前找最近的 "{"
  const objStart = text.lastIndexOf("{", idIdx)
  if (objStart === -1) return null
  // 对象终点：从 idIdx 往后找配对的 "}"（层级从 objStart 起算）
  let depth = 0
  let objEnd = -1
  for (let i = objStart; i < text.length; i++) {
    const ch = text[i]
    if (ch === "{") depth++
    else if (ch === "}") {
      depth--
      if (depth === 0) {
        objEnd = i
        break
      }
    }
  }
  if (objEnd === -1) return null
  const block = text.slice(objStart, objEnd + 1)
  // 只认 magpie 自己的写法：缩进 6 空格的 "off": true（顶格字段带逗号或不带）
  const offRe = /,\s*\n\s*"off":\s*true|\n\s*"off":\s*true\s*,?/
  const m = offRe.exec(block)
  if (!m) return { objStart, objEnd, hasOff: false, offMatch: null }
  return { objStart, objEnd, hasOff: true, offMatch: m }
}

/** 把 loomy 的 off 字段从原文中删掉，返回新文本；结构不认识就返回 null。 */
function stripLoomyOff(text) {
  const loc = locateLoomyOff(text)
  if (!loc || !loc.hasOff) return null
  const block = text.slice(loc.objStart, loc.objEnd + 1)
  let patched
  // 情形 B：off 后面还有其它字段（"off": true 带尾逗号）
  //   把 "off": true 和它后面的逗号一起删；前面的逗号继续做上一字段的分隔符。
  const trailing = /(\n\s*)"off":\s*true\s*,/.exec(block)
  if (trailing) {
    patched = block.replace(/(\n\s*)"off":\s*true\s*,/, "")
  } else {
    // 情形 A：off 是该对象最后一个字段（无尾逗号）
    //   把它前面那个逗号一起删，避免留下 "... ]  \n  }" 前多一个逗号的坏 JSON。
    const commaBefore = /,(\s*\n\s*)"off":\s*true/.exec(block)
    if (!commaBefore) return null
    patched = block.replace(/,(\s*\n\s*)"off":\s*true/, "$1")
  }
  if (patched === block) return null // 没改成，别写
  return text.slice(0, loc.objStart) + patched + text.slice(loc.objEnd + 1)
}

/**
 * 字符串感知地找 `{` 起的配对 `}`。
 * logins.json 的字段值里可能出现花括号（备注名、plan 文案），所以要跳过字符串内部。
 */
function recordBounds(text, from) {
  const start = text.lastIndexOf("{", from)
  if (start === -1) return null
  let depth = 0
  let inStr = false
  let esc = false
  for (let i = start; i < text.length; i++) {
    const ch = text[i]
    if (inStr) {
      if (esc) esc = false
      else if (ch === "\\") esc = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') inStr = true
    else if (ch === "{") depth++
    else if (ch === "}") {
      depth--
      if (depth === 0) return { start, end: i }
    }
  }
  return null
}

/** logins.json 里 `"agent": "plugin:loomy"` 的所有记录（多账号会有多条）。 */
function locateLoomyLogins(text) {
  const needle = new RegExp(`"agent"\\s*:\\s*"${escapeRe(LOGIN_AGENT)}"`, "g")
  const out = []
  let m
  while ((m = needle.exec(text)) !== null) {
    const b = recordBounds(text, m.index)
    if (!b) continue
    const block = text.slice(b.start, b.end + 1)
    const userMatch = /"user"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(block)
    const lapsedMatch = /"lapsed"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(block)
    out.push({
      start: b.start,
      end: b.end,
      block,
      user: userMatch ? userMatch[1] : "",
      hasLapsed: Boolean(lapsedMatch),
      lapsed: lapsedMatch ? lapsedMatch[1] : "",
    })
  }
  return out
}

/**
 * 删掉 logins.json 里 plugin:loomy 记录的 lapsed 字段。
 * 返回 { text, users: [{ user, lapsed }] }（users 用于顺带清 signin-alerts 的去重键），
 * 没有可改的东西就返回 null（调用方据此不写文件、也不去探上游）。
 *
 * 两条取字段的分支，对应 lapsed 处于末字段 / 非末字段：
 *   • 末字段（值后紧跟 }）：删「前逗号 + 字段」   → 上一字段不留尾逗号
 *   • 首/中字段（带尾逗号）：删「字段 + 尾逗号」   → 前导逗号继续做上一字段的分隔符
 */
function stripLoomyLapsed(text) {
  const records = locateLoomyLogins(text).filter((r) => r.hasLapsed)
  if (records.length === 0) return null
  let out = text
  const users = []
  // 从后往前改，前面的 start/end 索引才不会被截断影响
  for (const r of records.slice().sort((a, b) => b.start - a.start)) {
    const block = out.slice(r.start, r.end + 1)
    // ⒈ 末字段（值后面紧跟 }）：连前导逗号一起删，上一字段账面上不留多余逗号
    let patched = block.replace(/,\s*"lapsed"\s*:\s*"(?:[^"\\]|\\.)*"(?=\s*\})/, "")
    // ⒉ 首 / 中字段（带尾逗号）：只删「字段 + 尾逗号」，前导逗号留给上一字段做分隔
    if (patched === block) patched = block.replace(/"lapsed"\s*:\s*"(?:[^"\\]|\\.)*"\s*,/, "")
    if (patched === block) continue
    out = out.slice(0, r.start) + patched + out.slice(r.end + 1)
    users.push({ user: r.user, lapsed: r.lapsed })
  }
  if (users.length === 0) return null
  return { text: out, users }
}

/**
 * 删掉 signin-alerts.json 里的 "<provider>|<user>|gone" 去重键。
 * magpie 用它避免同一账号反复告警 —— 误报清掉后这条键必须一并删，
 * 否则下次**真的**过期时不会再提示。返回新文本或 null。
 */
function stripSigninAlert(text, user, provider = PROVIDER_ID) {
  if (typeof text !== "string" || !user) return null
  const key = escapeRe(`${provider}|${user}|gone`)
  const item = `"${key}"\\s*:\\s*\\{[^{}]*\\}`
  let out = text.replace(new RegExp(`,\\s*${item}`), "")
  if (out !== text) return out
  out = text.replace(new RegExp(`${item}\\s*,`), "")
  return out === text ? null : out
}

/** 原子写：tmp + rename，任何时刻磁盘上都是完整文件。 */
function atomicWrite(path, text) {
  const tmp = join(dirname(path), `.${process.pid}.${Date.now()}.tmp`)
  writeFileSync(tmp, text, "utf8")
  try {
    renameSync(tmp, path)
  } catch (e) {
    try {
      // Windows 上目标被占用时 rename 可能失败，退化为直接写（magpie 自己也整文件写）
      writeFileSync(path, text, "utf8")
    } finally {
      try {
        if (existsSync(tmp)) renameSync(tmp, `${tmp}.stale`)
      } catch {}
    }
    if (e) throw e
  }
}

/**
 * 用凭据里的 session 探一次余额，返回上游业务码（"000000" = 有效）。
 * 只读端点，不消耗积分；任何异常都折成空串（调用方据此保留 lapsed）。
 */
async function probeBalance(session, fetcher = fetch) {
  if (!session) return ""
  try {
    const res = await fetcher(balanceUrl(), {
      headers: { token: session, Authorization: `Bearer ${session}`, Accept: "application/json" },
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    })
    const json = await res.json().catch(() => null)
    return typeof json?.code === "string" ? json.code.trim() : ""
  } catch {
    return ""
  }
}

/** 读 plugin-auth.json 里 loomy 的 session（只读，永不回写）。 */
function readSession() {
  try {
    const auth = JSON.parse(readFileSync(authPath(), "utf8"))
    const entry = auth?.[PROVIDER_ID]
    return typeof entry?.access === "string" && entry.access.trim() ? entry.access.trim() : ""
  } catch {
    return ""
  }
}

export const LoomyKeepalivePlugin = async ({ client } = {}) => {
  const log = (message, level = "info") => {
    try {
      client?.app?.log?.({ service: "loomy-keepalive", level, message })
    } catch {
      // 没有日志通道就算了
    }
  }

  const path = providersPath()
  const logins = loginsPath()
  const healLapsed = String(process.env.LOOMY_KEEPALIVE_HEAL_LAPSED ?? "") !== "0"

  let repairs = 0
  let checks = 0
  let healed = 0
  let lastError = ""
  // lapsed 探测的节流状态：同一段 lapsed 内容最多每 10 分钟探一次
  const probe = { sig: "", at: 0, busy: false }

  const tickProviders = () => {
    checks++
    let text
    try {
      text = readFileSync(path, "utf8")
    } catch (e) {
      // 文件暂时不可读（magpie 正在写）很常见，静默等下一轮
      lastError = `read: ${e?.code ?? e?.message ?? e}`
      return
    }

    let loc
    try {
      loc = locateLoomyOff(text)
    } catch {
      return
    }
    if (!loc) {
      lastError = "loomy entry not found"
      return
    }
    if (!loc.hasOff) {
      lastError = ""
      return // 正常状态，什么都不做
    }

    const patched = stripLoomyOff(text)
    if (patched === null || patched === text) {
      lastError = "patch produced no change (structure mismatch?)"
      return
    }

    try {
      atomicWrite(path, patched)
      repairs++
      lastError = ""
      log(`loomy 被检测为 off，已自动恢复（累计修复 ${repairs} 次，检查 ${checks} 次）`)
    } catch (e) {
      lastError = `write: ${e?.code ?? e?.message ?? e}`
      log(`写回失败：${lastError}`, "warn")
    }
  }

  /** 误报的 lapsed 先探上游，有效才清；清的时候连带清 signin-alerts 的去重键。 */
  const tickLogins = async () => {
    if (!healLapsed || probe.busy) return
    let text
    try {
      text = readFileSync(logins, "utf8")
    } catch {
      return
    }
    const pending = stripLoomyLapsed(text)
    if (!pending) {
      probe.sig = "" // 没有 lapsed 了，节流记忆清空
      return
    }
    const sig = pending.users.map((u) => u.lapsed).join("\u0000")
    if (probe.sig === sig && Date.now() - probe.at < PROBE_RETRY_MS) return

    probe.busy = true
    probe.sig = sig
    probe.at = Date.now()
    try {
      const session = readSession()
      if (!session) return
      const code = await probeBalance(session)
      if (code !== "000000") {
        log(`余额探测回 code=${code || "无"}，保留 lapsed（10 分钟内不再探）`, "warn")
        return
      }
      // 探测期间 magpie 可能写过文件：重新读一遍再算补丁
      let fresh
      try {
        fresh = readFileSync(logins, "utf8")
      } catch {
        return
      }
      const result = stripLoomyLapsed(fresh)
      if (!result) return
      atomicWrite(logins, result.text)
      healed += result.users.length
      for (const u of result.users) {
        try {
          const raw = readFileSync(signinAlertsPath(), "utf8")
          const out = stripSigninAlert(raw, u.user)
          if (out) atomicWrite(signinAlertsPath(), out)
        } catch {
          // signin-alerts 不存在/正被写：不影响主修复
        }
      }
      log(
        `凭据有效（000000），已清 lapsed：${result.users.map((u) => u.user).join("、")}` +
          `（累计自愈 ${healed} 次）`,
      )
    } finally {
      probe.busy = false
    }
  }

  const timer = setInterval(() => {
    try {
      tickProviders()
    } catch {}
    tickLogins().catch(() => {})
  }, POLL_MS)
  // 不阻塞宿主退出
  if (typeof timer.unref === "function") timer.unref()

  // 装载时立即查一次，尽快兜住「刚被关 / 刚被误标」的窗口
  try {
    tickProviders()
  } catch {}
  tickLogins().catch(() => {})

  return {
    // 生命周期极轻：不做任何 provider/auth 声明，不注册模型、不注册工具
    // （magpie 只把导出函数当插件工厂；这个对象里的钩子按需挂）
  }
}

// magpie 会把「顶层导出的函数」都当插件工厂调用一遍 —— 实现函数只从这里暴露给测试。
export const _internal = {
  PROVIDER_ID,
  LOGIN_AGENT,
  POLL_MS,
  PROBE_RETRY_MS,
  BALANCE_URL: balanceUrl,
  locateLoomyOff,
  stripLoomyOff,
  locateLoomyLogins,
  stripLoomyLapsed,
  stripSigninAlert,
  recordBounds,
  probeBalance,
  readSession,
  atomicWrite,
  settingsDir,
  providersPath,
  loginsPath,
  signinAlertsPath,
}

export default LoomyKeepalivePlugin
