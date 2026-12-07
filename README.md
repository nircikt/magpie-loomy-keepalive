# magpie-loomy-keepalive

讯飞 Loomy provider 保活 + 登录标记自愈插件 for [Magpie](https://usemagpie.ai/)。

做两件 magpie 自己做不好的事，都只在**它写错**的时候动手，且都基于读到的原文做最小替换：

1. **provider 被关** → 自动打开（`providers.json`）
2. **「登录已过期」误报** → 凭据实测有效就自动清除（`logins.json`）

## 它解决什么问题

### Ⓐ 插件增删改后 Loomy 变成 switched off

magpie 宿主在**插件增删改 / 重启**时会把无关 provider 置为 `switched off`（社区已知陷阱），讯飞 Loomy 因此反复被关：网关层直接 404/502，模型不可用，必须手动 `magpie provider on loomy` 恢复。

宿主暴露给插件的接口（`magpie:{option,options,load,usage,account}`）全部只读，**插件没有 API 把自己的 provider 重新打开**——所以走文件层。

实测依据（2026-12-04）：magpie 网关**实时监听 `providers.json`** —— 手动给 loomy 条目加 `"off": true` 后约 2 秒网关即回 404，删掉该字段即恢复 200，全程无需重启。

### Ⓑ 卡片卡在「登录已过期，请重新登录」

Loomy 插件只要**有一次**上游请求拿到登录失效业务码（`020002` / `100002`），就回 `signIn:"expired"`。magpie 于是把 `logins.json` 里该账号记录写成：

```json
"lapsed": "177****6242's 讯飞 Loomy sign-in has expired — sign in again"
```

并在 `app.log` 打一行 `sign-in alert: lapsed 讯飞 Loomy <user>`。**这个标记是粘性的**：之后每次请求都成功（`signIn:"kept"`）也不会被清掉，卡片一直红着，而 `magpie accounts --json` 同时还能读到正常余额（自相矛盾就是这个 bug 的样子）。

实测依据（2026-12-08，本机）：lapsed 于 01:20:59 写入；03:01 用**同一个 token** 直连 `GET https://loomyad.xunfei.cn/api/v1/points/balance`（头 `token: <session>` + `Authorization: Bearer <session>`）回 `HTTP 200 / code=000000`，余额有效，并发 8 发（balance + identity 交替）全部 `000000` —— 凭据是好的，就是**一次上游抖动 + magpie 不复位**造成的误报。而且要等 14 天 TTL 到期才「自然消失」显然不行。

## 工作原理

每 5 秒一轮（装载时立即跑一次）：

| 目标 | 条件 | 动作 |
|---|---|---|
| `providers.json` | `id === "loomy"` 的对象含 `"off": true` | 从原文删掉该字段，原子写回 |
| `logins.json` | `"agent": "plugin:loomy"` 的记录含 `"lapsed"` | **先探上游**：凭据里的 session 请求 `/api/v1/points/balance`，回 `000000` 才删 `lapsed`，并删 `signin-alerts.json` 里 `loomy\|<user>\|gone` 这条告警去重键 |

其余情况（本来正常 / 没这条记录 / JSON 结构不认识 / 文件正被 magpie 写 / 探测失败）一律不动。

## 安全边界（硬性约束）

- 只碰 loomy 自己的东西：`providers.json` 里 loomy 的 `off`、`logins.json` 里 `plugin:loomy` 记录的 `lapsed`、`signin-alerts.json` 里 loomy 的那**一个**键；其它 provider / 账号 / 键绝不修改；
- 全部基于原文最小替换，不重新序列化整个文件（避免格式漂移与字段重排）；
- 幂等：内容没变绝不写；单次写入 tmp + rename 原子完成；
- 删 `lapsed` 的前置条件是上游明确回 `000000` —— 网络错误、超时、其它业务码都不写；
- 探测节流：同一条 `lapsed` 内容 10 分钟内最多探一次（默认 12 秒超时），上游挂了不会每 5 秒打一次；
- **绝不写 `plugin-auth.json`** —— 凭据本体只读；
- 不注册模型、不注册工具、不声明 provider。

## 安装

```bash
magpie plugin add github:nircikt/magpie-loomy-keepalive
```

装好后无需配置，加载即开始工作。

## 环境变量

| 变量 | 默认 | 作用 |
|---|---|---|
| `MAGPIE_CONFIG_DIR` | `~/.config/magpie`（Win 上会探测 `%APPDATA%\magpie`） | magpie 配置目录 |
| `LOOMY_API_BASE` | `https://loomyad.xunfei.cn` | 余额探测的上游地址 |
| `LOOMY_KEEPALIVE_HEAL_LAPSED` | 开 | `0` = 关掉 lapsed 自愈（只保留 provider 保活） |

## 验证

```bash
magpie plugin list          # 应显示 Loomy Keepalive 0.1.1 且 on
magpie accounts loomy --json   # 不应再出现 "lapsed"
```

人为复现误报（插件应在 5 秒内清掉并记一条日志）：

```powershell
# 1. 往 logins.json 的 plugin:loomy 记录里塞一个 lapsed（备份先）
# 2. 等 5 秒
magpie log -n 20 | Select-String loomy-keepalive
# 3. 再查
magpie accounts loomy --json | Select-String lapsed   # 应为空
```

关掉插件后手动关 provider，再打开插件，5 秒内 loomy 应自动回到 on 且网关 200。

## 已知限制

- 轮询间隔 5 秒：被关 / 被误标后最多有 5 秒窗口（实测 magpie 写盘到网关生效本身就有约 2 秒延迟，整体感知很小）。
- 探测失败会按 10 分钟退避重试；上游长时间不可用时，卡片会保持「已过期」——这是有意的（宁可不修，也不把真过期当误报清掉）。
- 多账号场景下，`plugin-auth.json` 里 loomy 只有一份 session，所以自愈以「该 session 有效」为准清掉该 provider 所有 `plugin:loomy` 记录的 `lapsed`。
- 依赖 magpie 实时监听 `providers.json` 的行为（2026-12-04 本机实测成立；若 magpie 未来改为只在启动时读取，本插件需要改为调用宿主接口的新方案）。
