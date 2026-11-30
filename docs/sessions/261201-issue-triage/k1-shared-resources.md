# K1 通知服务：共享状态文件清单

每个监听端口使用 `${XDG_STATE_HOME:-$HOME/.local/state}/herdweb/<port>`。同一目录由一个 `serve` 进程拥有；多个实例用不同端口或不同状态根。K1 不为跨进程共享同一状态根和端口增加锁。

| 资源 | 写入方 | 读取方与边界 |
| --- | --- | --- |
| `events.jsonl` | `src/notify/service.ts` 的 `dispatchEvent`，由 HTTP 和 `serve` 内部生产者调用；`src/notify/state.ts` 同步追加，延后用同目录临时文件重写并重命名 | `src/notify/history.ts` 解析磁盘历史，由 `GET /api/events/history` 暴露给面板；读者看到裁剪前或裁剪后的文件。去重、lane 时间、排队和外发在追加成功后才更新。`kind=test` 保留不落盘的契约。 |
| `last-session.json` | `src/serve.ts` 的 `onExit` 独立写入退出事实，即使通知历史追加失败也继续 | `src/serve.ts` 启动时读取快照，决定是否播报重启。 |
| `push-subscriptions.json` | `src/notify/routes.ts` 的订阅/退订；`src/notify/service.ts` 的外发结果合并及过期清理 | Web Push 发送和维护；与 `events.jsonl` 不构成事务。 |
| `notify-settings.json` | `PUT /api/notify/settings` | 通知面板及外发策略读取 away mode。 |
| `vapid.json` | `src/notify/push.ts` 中的 VAPID 密钥初始化 | 服务启动、VAPID 公钥路由、Web Push 发送。 |

测试为每个新用例创建独立临时状态目录；真实 `serve` 子进程通过 `XDG_STATE_HOME` 消费其专用根目录。不向宿主生产通知状态或远程推送端点写入。
