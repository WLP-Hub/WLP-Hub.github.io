---
name: 实时协作白板
description: 基于 CRDT 的多人协作白板，支持自由绘制、便签与激光笔指示，延迟低于 50ms。
tech: ["Vue", "WebSocket", "Canvas", "Redis"]
status: maintenance
order: 2
featured: true
---

多人同时画图，延迟低于 50ms。

## 核心设计

- **CRDT 数据模型**：无中心服务器的冲突合并，断线重连后自动收敛
- **WebSocket 长连接 + Redis Pub/Sub**：广播分发，房间隔离
- **Canvas 渲染层**：绘制操作本地立即回显（乐观更新），远端操作异步同步

## 遗留问题

激光笔指示是临时方案（高频心跳包），下个版本计划改为独立信道的 UDP 语义。
