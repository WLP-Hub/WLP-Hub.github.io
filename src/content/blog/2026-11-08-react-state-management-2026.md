---
title: 2026 年 React 状态管理选型指南
description: Zustand、Jotai、Redux Toolkit 之外，还有哪些值得关注的选择？
pubDate: 2026-11-08
tags: ["React", "前端"]
featured: false
---

Zustand 和 Jotai 已经是默认答案，但选型不该只有两个选项。

## 先问规模

状态管理的第一定律：**状态共享半径决定方案复杂度**。

- 半径为组件内：`useState` 就够
- 半径为模块内：Context + useReducer
- 半径为全局：才轮到 Zustand / Jotai / RTK 出场

## 三个值得关注的选项

1. **Signals**：细粒度更新绕过了重渲染问题，配合编译器方案是趋势
2. **Server State 与 Client State 分离**：TanStack Query 管服务端状态后，剩下的客户端状态往往少到不需要"管理"
3. **URL 即状态**：筛选、分页、标签页这类状态放进 URL，刷新、分享、后退全部免费获得

## 结论

2026 年的最佳实践不是选对库，而是**减少需要全局管理的状态**。库解决的是症状，架构才是病因。
