// 核心文本处理的单元测试：不动 magpie、不动 providers.json，
// 只验证 locateLoomyOff / stripLoomyOff 在各种真实结构下正确、幂等、不破坏 JSON。

import { test } from "node:test"
import assert from "node:assert/strict"
import { _internal } from "../index.mjs"
// magpie 会把「顶层导出的函数」都当插件工厂调用一遍，所以实现函数不能顶层导出；
// 测试从 _internal 拿（这是原插件同一约定：⚠ 入口文件不要导出函数）。
const { locateLoomyOff, stripLoomyOff, PROVIDER_ID } = _internal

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
  const text = sample('')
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
  // pickedFrom 数组必须还在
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
  const text = sample('')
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
