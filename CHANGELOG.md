# 更新日志

## 0.1.1 — 2026-12-08

新增 **「登录已过期」误报自愈**（`logins.json` 的 `lapsed`）。

- 背景实测：插件只要有一次上游请求拿到登录失效业务码（`020002` / `100002`），就回 `signIn:"expired"`，magpie 随即把 `logins.json` 里该账号记录写成 `"lapsed": "<user>'s 讯飞 Loomy sign-in has expired — sign in again"` 并打 `sign-in alert`；**这个标记不会自己消失**，之后每次请求都成功（`signIn:"kept"`）也不清，卡片一直红着。本机 2026-12-08 01:20:59 就是这样被误标的，而 03:01 同一 token 直连 `/api/v1/points/balance` 回 `code=000000`、并发 8 发全正常。
- 自愈逻辑：发现 `plugin:loomy` 记录带 `lapsed` 时，先用凭据里的 session 探一次余额接口；**只有**上游明确回 `000000` 才从原文里删掉该字段（连同 `signin-alerts.json` 里 `loomy|<user>|gone` 这项告警去重键，否则下次真过期不再告警）。探不通、超时、其它业务码一律不写文件。
- 节流：同一条 `lapsed` 内容 10 分钟内最多探一次上游（默认 12 秒超时），上游挂了不会每 5 秒打一次。
- 安全：探测用的 session 只从 `plugin-auth.json` **只读**取用，绝不回写凭据；`MAGPIE_CONFIG_DIR` / `LOOMY_API_BASE` 可覆盖路径与上游地址，`LOOMY_KEEPALIVE_HEAL_LAPSED=0` 可关掉这一项自愈。
- 单元测试 26/26：新增 lapsed 落在首/中/末字段、多条 loomy 记录只清带标记的那条、幂等、字段值含花括号不切错对象、`signin-alerts` 首/中/末键位、探测码判据（000000 / 100002 / 网络异常 / 空 session）等 16 例。

## 0.1.0 — 2026-12-04

首个版本。

- 新增 5 秒轮询监测 `providers.json`：发现 `id === "loomy"` 的条目带 `"off": true` 时，最小替换删掉该字段并原子写回（实测 magpie 网关实时监听该文件，写回即生效，无需重启）。
- 安全约束：只动 loomy 一个字段；基于原文最小替换，不重排文件；幂等（内容没变绝不写）；tmp+rename 原子写。
- 单元测试 10/10：覆盖 off 在中间/末尾、幂等、无 loomy、其它 provider 不受影响等情形。
- 实机验证：手动加 off → 2 秒内网关 404 → 插件删字段 → 网关恢复 200。
