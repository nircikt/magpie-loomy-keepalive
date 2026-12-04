// magpie-loomy-keepalive —— 讯飞 Loomy provider 保活插件
//
// 问题：magpie 宿主在插件增删改 / 重启时会把无关 provider 置 off（陷阱 #6/#45），
// 讯飞 Loomy 因此反复变成 switched off，网关层直接 404/502。宿主暴露给插件的
// magpie:{option,options,load,usage,account} 全是只读接口，插件无法调 CLI 改开关。
//
// 实测依据（2026-12-04）：magpie 网关**实时监听 providers.json**——
//   手动把 loomy 条目加 "off":true 后 2 秒，网关即回 404；删掉字段即恢复 200。
//   全程无需重启 magpie。⇒ 插件直接精准写文件即可生效。
//
// 方案：注册一个轻量 interval 钩子，轮询 providers.json：
//   1. 只解析 JSON，找 id === "loomy" 的条目；
//   2. off 为 true → 原样保留其它内容，仅删除该字段，写回；
//   3. 其余情况（on / 字段不存在 / 解析失败 / 文件正被写）一律不动。
//
// 安全边界（硬性约束）：
//   - 绝不改其它 provider 的任何字段；
//   - 写回用「读到的原串做最小替换」而非重新序列化整个文件，避免格式漂移；
//   - 写前比对内容，内容没变绝不写（幂等，避免与 magpie 的写入互相踩）；
//   - 单次写入原子（tmp + rename），magpie 任何时刻读到的都是完整 JSON。

import { readFileSync, writeFileSync, renameSync, existsSync } from "node:fs"
import { join, dirname } from "node:path"
import { homedir, tmpdir } from "node:os"

const PROVIDER_ID = "loomy"
const POLL_MS = 5000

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

/** 原子写：tmp + rename，任何时刻磁盘上都是完整文件。 */
function atomicWrite(path, text) {
  const tmp = join(dirname(path), `.providers.json.${process.pid}.${Date.now()}.tmp`)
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

export const LoomyKeepalivePlugin = async ({ client } = {}) => {
  const log = (message, level = "info") => {
    try {
      client?.app?.log?.({ service: "loomy-keepalive", level, message })
    } catch {
      // 没有日志通道就算了
    }
  }

  const path = providersPath()
  let repairs = 0
  let checks = 0
  let lastError = ""

  const tick = () => {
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

  const timer = setInterval(tick, POLL_MS)
  // 不阻塞宿主退出
  if (typeof timer.unref === "function") timer.unref()

  // 装载时立即查一次，尽快兜住「刚被关」的窗口
  try {
    tick()
  } catch {}

  return {
    // 生命周期极轻：不做任何 provider/auth 声明，不注册模型、不注册工具
    // （magpie 只把导出函数当插件工厂；这个对象里的钩子按需挂）
  }
}

export const _internal = {
  PROVIDER_ID,
  POLL_MS,
  locateLoomyOff,
  stripLoomyOff,
  atomicWrite,
  settingsDir,
  providersPath,
}

export default LoomyKeepalivePlugin
