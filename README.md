# magpie-loomy-keepalive

讯飞 Loomy provider 保活插件 for [Magpie](https://usemagpie.ai/)。

## 它解决什么问题

magpie 宿主在**插件增删改 / 重启**时会把无关 provider 置为 `switched off`（社区已知陷阱），讯飞 Loomy 因此反复被关：网关层直接 404/502，模型不可用，必须手动 `magpie provider on loomy` 恢复。

宿主暴露给插件的接口（`magpie:{option,options,load,usage,account}`）全部只读，**插件没有 API 把自己的 provider 重新打开**——所以本插件走文件层。

## 工作原理（2026-12-04 实测依据）

magpie 网关**实时监听 `providers.json`**：手动给 loomy 条目加 `"off": true` 后约 2 秒网关即回 404，删掉该字段即恢复 200，全程无需重启。

本插件注册一个 5 秒轮询：

1. 读 `providers.json`，定位 `id === "loomy"` 的对象；
2. 该对象含 `"off": true` → 从原文中**最小替换**删掉这个字段，原子写回；
3. 其余情况（本来 on / 无 loomy / 解析失败 / 文件正被 magpie 写）一律不动。

## 安全边界（硬性约束）

- **只动 loomy 一个字段**，其它 provider 的任何内容绝不修改；
- 写回基于读到的原文做最小替换，不重新序列化整个文件（避免格式漂移与字段重排）;
- 内容没变绝不写（幂等），单次写入 tmp+rename 原子完成；
- 不发任何上游请求，不加模型、不加工具、不声明 provider——除了这一个保活行为，插件对 magpie 零侵入。

## 安装

```bash
magpie plugin add github:nircikt/magpie-loomy-keepalive
```

安装后无需任何配置，加载即开始监测（装载时立即查一次，之后每 5 秒一轮）。

## 验证

```bash
curl http://127.0.0.1:<网关端口>/v1/chat/completions -d '{"model":"loomy/Hy4-Flash",...}'
```

手动把 `providers.json` 里 loomy 的 `"off": true` 加回去，5 秒内插件会删掉它；再请求即恢复 200。

## 已知限制

- 轮询间隔 5 秒，即被关后最多有 5 秒的 404 窗口（实测 magpie 写盘到网关生效本身就有约 2 秒延迟，整体感知很小）；
- 依赖 magpie 实时监听 `providers.json` 的行为（2026-12-04 在本机 magpie 上实测成立；若 magpie 未来改为只在启动时读取，本插件需要改为调用宿主接口的新方案）。
