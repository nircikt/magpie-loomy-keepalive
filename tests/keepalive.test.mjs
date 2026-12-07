// 核心文本处理的单元测试：不动 magpie、不动 providers.json / logins.json，
// 只验证 locateLoomyOff / stripLoomyOff（Ⓐ provider 保活）与
// locateLoomyLogins / stripLoomyLapsed / stripSigninAlert（Ⓑ 登录标记自愈）
// 在各种真实结构下正确、幂等、不破坏 JSON。

import { test } from "node:test"
import assert from "node:assert/strict"
import { _internal } from "../index.mjs"
// magpie 会把「顶层导出的函数」都当插件工厂调用一遍，所以实现函数不能顶层导出；
// 测试从 _internal 拿（这是原插件同一约定：⚠ 入口文件不要导出函数）。
const {
  locateLoomyOff,
  stripLoomyOff,
  locateLoomyLogins,
  stripLoomyLapsed,
  stripSigninAlert,
  recordBounds,
  probeBalance,
  PROVIDER_ID,
  LOGIN_AGENT,
} = _internal

// ════════════════════════════════════════════════════════════════════
// Ⓐ providers.json
// ════════════════════════════════════════════════════════════════════

// 从真实 providers.json 结构构造样本（字段顺序按 magpie 实际写回格式）
// loomyOff 占位符插入位置：pickedFrom 数组闭合后的逗号之后。
function sample(loomyOff) {
  return `{
  "providers": [
    {
      "id": "mcloud",
      "name": "",
      "key": "",
      "off": true,
      "hidden": true
    },
    {
      "id": "loomy",
      "name": "",
      "key": "",
      "accountConcurrency": {
        "177****6242": 8
      },
      "proxy": "direct",
      "models": [
        "Hy4-Flash",
        "GLM-5.3-Flash"
      ],
      "pickedFrom": [
        "spark-x2.6",
        "mimo-v2.5"
      ],${loomyOff}
    },
    {
      "id": "free-pool",
      "off": true
    }
  ]
}`
}

test("locateLoomyOff：off 在中间字段（无尾逗号）能识别", () => {
  const text = sample('\n      "off": true')
  const loc = locateLoomyOff(text)
  assert.ok(loc, "应定位到 loomy 对象")
  assert.equal(loc.hasOff, true)
})

test("locateLoomyOff：off 带尾逗号能识别", () => {
  const text = sample('\n      "off": true,')
  const loc = locateLoomyOff(text)
  assert.ok(loc)
  assert.equal(loc.hasOff, true)
})

test("locateLoomyOff：loomy 无 off 字段 → hasOff false", () => {
  const text = sample("")
  const loc = locateLoomyOff(text)
  assert.ok(loc)
  assert.equal(loc.hasOff, false)
})

test("stripLoomyOff：off 无尾逗号 → 删掉后 JSON 合法且其它 provider 不动", () => {
  const text = sample('\n      "off": true')
  const patched = stripLoomyOff(text)
  assert.ok(patched, "应产出新文本")
  assert.doesNotThrow(() => JSON.parse(patched))
  const after = JSON.parse(patched).providers.find((p) => p.id === "loomy")
  assert.equal(after.off, undefined)
  const mcloud = JSON.parse(patched).providers.find((p) => p.id === "mcloud")
  assert.equal(mcloud.off, true)
  assert.deepEqual(after.models, ["Hy4-Flash", "GLM-5.3-Flash"])
})

test("stripLoomyOff：off 在字段中间（后面还有 hidden）→ 删掉后 JSON 合法且 hidden 保留", () => {
  const text = sample('\n      "off": true,\n      "hidden": true')
  const patched = stripLoomyOff(text)
  assert.ok(patched)
  assert.doesNotThrow(() => JSON.parse(patched))
  const after = JSON.parse(patched).providers.find((p) => p.id === "loomy")
  assert.equal(after.off, undefined)
  assert.equal(after.hidden, true, "off 后面的字段必须原样保留")
  assert.deepEqual(after.pickedFrom.slice(-1), ["mimo-v2.5"])
})

test("stripLoomyOff：幂等——第一次产出补丁，第二次返回 null（无需改动）", () => {
  const text = sample('\n      "off": true')
  const once = stripLoomyOff(text)
  assert.ok(once, "第一次应产出新文本")
  const twice = stripLoomyOff(once)
  assert.equal(twice, null, "第二次已无 off，应返回 null 表示无需改动")
})

test("stripLoomyOff：无 off 字段时返回 null（不写文件）", () => {
  const text = sample("")
  assert.equal(stripLoomyOff(text), null)
})

test("locateLoomyOff：没有 loomy 条目 → null", () => {
  const text = `{ "providers": [ { "id": "mcloud", "off": true } ] }`
  assert.equal(locateLoomyOff(text), null)
})

test("locateLoomyOff：只有其它 provider 带 off，loomy 没有 → hasOff false", () => {
  const text = `{
  "providers": [
    { "id": "mcloud", "off": true },
    { "id": "loomy", "models": ["Hy4-Flash"] },
    { "id": "free-pool", "off": true }
  ]
}`
  const loc = locateLoomyOff(text)
  assert.ok(loc)
  assert.equal(loc.hasOff, false)
})

test("PROVIDER_ID 常量正确", () => {
  assert.equal(PROVIDER_ID, "loomy")
})

// ════════════════════════════════════════════════════════════════════
// Ⓑ logins.json / signin-alerts.json
// ════════════════════════════════════════════════════════════════════

// 按真实 logins.json 的数组结构构造样本（顶层是 [ … ]，magpie 自己写的 pretty JSON）。
// loomyTail 插在 loomy 记录 "home": "loomy" 之后（决定 lapsed 是末字段还是中间字段）。
function loginsSample({ loomyTail = "", user = "177****6242", before = true } = {}) {
  const head = before
    ? `  {
    "id": "ac8908e014537932",
    "agent": "plugin:llm7-free",
    "user": "API key",
    "plan": "Anonymous / fair use",
    "seen": "2026-11-26T17:42:26Z",
    "on": true,
    "auth": null,
    "home": "llm7-free"
  },
`
    : ""
  return `[
${head}  {
    "id": "ee857e3657f4ce5a",
    "agent": "plugin:loomy",
    "user": "${user}",
    "plan": "个人",
    "seen": "2026-11-23T22:50:46Z",
    "on": true,
    "auth": null,
    "home": "loomy"${loomyTail}
  },
  {
    "id": "25415e247b91ddce",
    "agent": "plugin:marvis",
    "user": "QQ·A.",
    "plan": "Marvis 令牌",
    "seen": "2026-12-05T05:39:57Z",
    "on": true,
    "auth": null,
    "home": "marvis",
    "first": true
  }
]`
}

const LAPSED = "177****6242's 讯飞 Loomy sign-in has expired — sign in again"

test("locateLoomyLogins：认出 plugin:loomy 记录，带出 user 与 lapsed", () => {
  const text = loginsSample({ loomyTail: `,\n    "lapsed": "${LAPSED}"` })
  const rows = locateLoomyLogins(text)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].user, "177****6242")
  assert.equal(rows[0].hasLapsed, true)
  assert.equal(rows[0].lapsed, LAPSED)
})

test("locateLoomyLogins：没有 loomy 记录 → 空数组", () => {
  const text = loginsSample({}).replace('"agent": "plugin:loomy"', '"agent": "plugin:other"')
  assert.deepEqual(locateLoomyLogins(text), [])
})

test("stripLoomyLapsed：lapsed 是末字段 → 删掉后 JSON 合法、其它记录原样", () => {
  const text = loginsSample({ loomyTail: `,\n    "lapsed": "${LAPSED}"` })
  const res = stripLoomyLapsed(text)
  assert.ok(res, "应产出新文本")
  assert.doesNotThrow(() => JSON.parse(res.text))
  const after = JSON.parse(res.text)
  const loomy = after.find((r) => r.agent === "plugin:loomy")
  assert.equal(loomy.lapsed, undefined)
  assert.equal(loomy.home, "loomy", "前一字段必须保留")
  assert.equal(after.length, 3, "记录条数不变")
  assert.equal(after.find((r) => r.agent === "plugin:marvis").first, true)
  assert.deepEqual(res.users.map((u) => u.user), ["177****6242"])
})

test("stripLoomyLapsed：lapsed 在中间（后面还有 first）→ first 保留、JSON 合法", () => {
  const text = loginsSample({ loomyTail: `,\n    "lapsed": "${LAPSED}",\n    "first": true` })
  const res = stripLoomyLapsed(text)
  assert.ok(res)
  assert.doesNotThrow(() => JSON.parse(res.text))
  const loomy = JSON.parse(res.text).find((r) => r.agent === "plugin:loomy")
  assert.equal(loomy.lapsed, undefined)
  assert.equal(loomy.first, true)
})

test("stripLoomyLapsed：lapsed 是记录首字段 → JSON 合法", () => {
  const text = `[
  {
    "lapsed": "${LAPSED}",
    "id": "ee857e3657f4ce5a",
    "agent": "plugin:loomy",
    "user": "177****6242",
    "home": "loomy"
  }
]`
  const res = stripLoomyLapsed(text)
  assert.ok(res)
  assert.doesNotThrow(() => JSON.parse(res.text))
  const loomy = JSON.parse(res.text)[0]
  assert.equal(loomy.lapsed, undefined)
  assert.equal(loomy.id, "ee857e3657f4ce5a")
})

test("stripLoomyLapsed：幂等——第二次返回 null", () => {
  const text = loginsSample({ loomyTail: `,\n    "lapsed": "${LAPSED}"` })
  const once = stripLoomyLapsed(text)
  assert.ok(once)
  assert.equal(stripLoomyLapsed(once.text), null)
})

test("stripLoomyLapsed：没有 lapsed 时返回 null（不去探上游、不写文件）", () => {
  assert.equal(stripLoomyLapsed(loginsSample({})), null)
})

test("stripLoomyLapsed：多条 loomy 记录只清带 lapsed 的那条", () => {
  const text = `[
  {
    "id": "a1",
    "agent": "plugin:loomy",
    "user": "138****0000",
    "home": "loomy"
  },
  {
    "id": "a2",
    "agent": "plugin:loomy",
    "user": "177****6242",
    "home": "loomy",
    "lapsed": "${LAPSED}"
  }
]`
  const res = stripLoomyLapsed(text)
  assert.ok(res)
  assert.doesNotThrow(() => JSON.parse(res.text))
  const rows = JSON.parse(res.text)
  assert.equal(rows[0].lapsed, undefined, "本来没有 lapsed 的记录不应被加字段")
  assert.equal(rows[1].lapsed, undefined)
  assert.deepEqual(res.users.map((u) => u.user), ["177****6242"])
})

test("recordBounds：字段值里出现花括号也不切错对象", () => {
  const text = `[
  {
    "agent": "plugin:loomy",
    "user": "a{b}c",
    "plan": "个人 }",
    "home": "loomy"
  },
  { "agent": "plugin:other" }
]`
  const rows = locateLoomyLogins(text)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].user, "a{b}c")
  assert.doesNotThrow(() => JSON.parse(rows[0].block))
})

test("stripSigninAlert：中间项 → 删掉该键，其余键保留", () => {
  const text = '{"codearts|x|gone":{"at":"t1"},"loomy|177****6242|gone":{"at":"t2"},"orcaterm|y|gone":{"at":"t3"}}'
  const out = stripSigninAlert(text, "177****6242")
  assert.ok(out)
  assert.doesNotThrow(() => JSON.parse(out))
  const keys = Object.keys(JSON.parse(out))
  assert.deepEqual(keys, ["codearts|x|gone", "orcaterm|y|gone"])
})

test("stripSigninAlert：末项 → 不留尾逗号", () => {
  const text = '{"codearts|x|gone":{"at":"t1"},"loomy|177****6242|gone":{"at":"t2"}}'
  const out = stripSigninAlert(text, "177****6242")
  assert.ok(out)
  assert.doesNotThrow(() => JSON.parse(out))
  assert.deepEqual(Object.keys(JSON.parse(out)), ["codearts|x|gone"])
})

test("stripSigninAlert：首项 → 不留前导逗号", () => {
  const text = '{"loomy|177****6242|gone":{"at":"t2"},"codearts|x|gone":{"at":"t1"}}'
  const out = stripSigninAlert(text, "177****6242")
  assert.ok(out)
  assert.doesNotThrow(() => JSON.parse(out))
  assert.deepEqual(Object.keys(JSON.parse(out)), ["codearts|x|gone"])
})

test("stripSigninAlert：没有该键 → null（不写文件）", () => {
  const text = '{"codearts|x|gone":{"at":"t1"}}'
  assert.equal(stripSigninAlert(text, "177****6242"), null)
})

test("stripSigninAlert：不带 user 的 loomy 键（别的 provider）不受影响", () => {
  const text = '{"mcloud|177****6242|gone":{"at":"t1"}}'
  assert.equal(stripSigninAlert(text, "177****6242"), null)
})

test("probeBalance：上游 000000 → 返回该码；网络异常 → 空串（调用方据此不动文件）", async () => {
  const ok = await probeBalance("session-abc", async () => ({
    json: async () => ({ code: "000000", desc: "成功" }),
  }))
  assert.equal(ok, "000000")

  const denied = await probeBalance("session-abc", async () => ({
    json: async () => ({ code: "100002", desc: "登录已失效" }),
  }))
  assert.equal(denied, "100002")

  const broken = await probeBalance("session-abc", async () => {
    throw new Error("ECONNRESET")
  })
  assert.equal(broken, "")

  assert.equal(await probeBalance("", async () => ({ json: async () => ({ code: "000000" }) })), "")
})

test("LOGIN_AGENT 常量与 magpie 的登录记录一致", () => {
  assert.equal(LOGIN_AGENT, "plugin:loomy")
})
