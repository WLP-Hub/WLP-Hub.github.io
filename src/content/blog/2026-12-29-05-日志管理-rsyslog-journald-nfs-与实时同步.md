---
title: "05 日志管理 rsyslog/journald、NFS 与实时同步"
description: "---"
pubDate: 2026-12-29
tags: ["Linux","systemd","虚拟机"]
---

# 05 日志管理 rsyslog/journald、NFS 与实时同步

> 学完这篇，你能做三件在生产环境中很常见、又经常相互牵连的事：  
> 1. 用 `journald` 和 `rsyslog` 把本机与多台主机的日志集中起来，并给日志设置保留时间和磁盘上限；  
> 2. 搭好一个只允许内网访问的 NFSv4.2 共享，知道 `root_squash`、`all_squash` 到底保护了什么；  
> 3. 用 `rsync + cron` 做定期增量同步，用 `lsyncd` 或 `inotifywait + rsync` 做文件事件驱动的准实时镜像，并清楚它为什么**不是备份，也不是高可用**。  
>
> 主线环境是 Rocky Linux 10 与 Ubuntu 24.04 的原生软件包和 systemd。命令中 `[Rocky]`、`[Ubuntu]` 表示发行版差异，没有标注的命令两边都可以用。  
> 实验网段统一为 `192.168.10.0/24`；所有示例密码一律写成 `CHANGE_ME`，请在实验环境替换，不要把真实密码写进文档或脚本。

---

## 0. 实验拓扑与前置

| 主机名 | IP | 角色 | 说明 |
|---|---|---|---|
| `log01` | 192.168.10.55 | 日志服务器 | 接收本实验日志，TCP 514 |
| `nfs01` | 192.168.10.56 | NFS 服务端 | 导出 `/srv/nfs/share` |
| `client01` | 192.168.10.20 | NFS 客户端 | 挂载到 `/mnt/nfs-share` |
| `web01` | 192.168.10.21 | 同步源 | 被同步目录 `/srv/app-data` |
| `backup01` | 192.168.10.58 | 同步目标 | 镜像目录 `/srv/backup/app-data` |

你不用真的准备五台虚拟机：可以只准备两台，例如一台 Rocky 10、一台 Ubuntu 24.04，按角色依次完成日志、NFS、同步实验；多台机器只是为了让方向更直观。第 5 节若只做定期同步，也可以只在一台机器上用本地目录练习 `rsync`。

开工前请确认：

```bash
cat /etc/os-release
# 应为 Rocky Linux 10.x 或 Ubuntu 24.04.x
ip -4 -brief address
# 找到本实验使用的网卡和 192.168.10.x 地址；下面的示例网卡名假设为 ens33
ping -c 2 192.168.10.1
# 和网关互通；在云环境中换成你的网关或同网段另一台实验机
sudo systemctl is-active systemd-journald rsyslog
# active 或 inactive 都可能；后文会按需启动
```

**危险操作提醒：**

- 修改防火墙、NFS 导出、systemd 单元前先给虚拟机打快照，或至少备份相关配置；保留一个 SSH 会话之外的虚拟机控制台，避免把自己锁在外面。
- 本教程所有命令默认在实验环境执行。`rsync --delete`、NFS 的 `rw` 导出和 `lsyncd` 的删除传播都会真的删除目标文件。
- 示例目录、用户名、UID/GID 都是实验约定。生产环境先盘点已有用户和目录，不要直接照搬覆盖。

为了少写 IP 和主机名，实验里也可以先在每台机器的 `/etc/hosts` 追加（需要 `sudo`；这不会替代正式 DNS）：

```text
192.168.10.55 log01
192.168.10.56 nfs01
192.168.10.20 client01
192.168.10.21 web01
192.168.10.58 backup01
```

---

## 1. 先分清两套日志系统：journald 与 rsyslog

很多初学者会问：“我改了 `/etc/rsyslog.conf`，为什么在 `/var/log/messages` 里看不到 systemd 服务的标准输出？”或者反过来：“`journalctl` 里有日志，为什么文件里没有？”

### 1.1 它们各自负责什么

| 组件 | 数据形态 | 主要来源 | 常见位置 |
|---|---|---|---|
| `systemd-journald` | 二进制、带索引的 journal | 内核环形缓冲区、systemd 单元、服务 stdout/stderr、syslog 套接字 | `/run/log/journal`（内存）或 `/var/log/journal`（落盘） |
| `rsyslog` | 普通文本文件，并可按规则转发 | 从 syslog 套接字、journald 或网络收到的消息 | `/var/log/messages`、`/var/log/syslog`、`/var/log/secure`、`/var/log/auth.log` 等 |
| 应用程序自己的日志 | 文本或结构化格式 | nginx、PostgreSQL、应用代码 | `/var/log/nginx/`、`/var/log/postgresql/` 等 |

在典型的 Rocky Linux 10 与 Ubuntu 24.04 上，`rsyslog` 会从 systemd-journald 读取消息，再写入传统文本文件；具体走 `imjournal`（读 journal 文件/接口）还是 `imuxsock`（读 syslog 套接字），取决于发行版自带的 `/etc/rsyslog.conf` 与 drop-in。**不需要为了理解日志而强行把两个服务拆开**，但要记住：

- `journalctl` 看到的是 journald 的记录；它不依赖文本文件是否存在。
- `tail /var/log/messages` 或 `/var/log/syslog` 看到的是 rsyslog 写出的副本（或 rsyslog 自己的日志）。
- 集中日志需要 rsyslog 把消息发到远端；journald 原生也可以通过网络发送，但本教程用 rsyslog 做转发。

### 1.2 两个发行版默认文本日志的差异

| 日志内容 | Rocky Linux 10 | Ubuntu 24.04 |
|---|---|---|
| 通用系统日志 | `/var/log/messages` | `/var/log/syslog` |
| 认证/安全日志 | `/var/log/secure` | `/var/log/auth.log` |
| 计划任务 cron | `/var/log/cron` | 通常进入 `/var/log/syslog` |
| rsyslog 主配置 | `/etc/rsyslog.conf` | `/etc/rsyslog.conf` |
| rsyslog drop-in 目录 | `/etc/rsyslog.d/*.conf` | `/etc/rsyslog.d/*.conf` |
| 日志轮转主配置/目录 | `/etc/logrotate.conf`、`/etc/logrotate.d/` | 同左 |
| rsyslog 服务名 | `rsyslog.service` | `rsyslog.service` |

不要假设“Rocky 的日志一定只在 messages，Ubuntu 一定只在 syslog”：只要某个 facility 没有被 rsyslog 规则写入文件，它就可能只留在 journald 里。排障时先看 `journalctl`，再看具体文件。

---

## 2. journald：查询、持久化与磁盘配额

### 2.1 最常用的查询命令

```bash
# 最近 50 行；-n 可跟数字
journalctl -n 50 --no-pager

# 某个服务的日志，例如 ssh（服务名两边略有差异）
journalctl -u ssh -n 50 --no-pager          # Ubuntu 的 ssh.service
journalctl -u sshd -n 50 --no-pager         # Rocky 的 sshd.service
# 注意：sshd.service 在 Ubuntu 上可能是别名，查不到时用 systemctl list-unit-files 'ssh*'

# 实时跟踪；按 Ctrl+C 退出
journalctl -u rsyslog -f

# 本次启动以来的日志
journalctl -b -p err --no-pager
# -p err 表示 err、crit、alert、emerg 级别；想包含 warning 用 -p warning

# 时间范围；时间按本机时区，推荐写完整日期
journalctl --since "2026-12-20 09:00:00" --until "2026-12-20 10:00:00" --no-pager

# 跟踪指定可执行文件或 PID；_COMM 是进程名，不是 systemd 单元名
journalctl _COMM=sshd -n 30 --no-pager
journalctl _PID=1234 -n 30 --no-pager

# 在内核日志中搜索关键字
journalctl -k --grep='NFS'

# 列出可用启动记录（持久化后才能跨重启查看）
journalctl --list-boots

# 查看 boot 总数、当前 boot 偏移；-b -1 表示上一次启动
journalctl -b -1 -n 20 --no-pager
```

查看 journal 占用了多少磁盘：

```bash
journalctl --disk-usage
# 示例：Archived and active journals take up 120.5M in the file system.
```

### 2.2 volatile 还是 persistent

`journald.conf` 的 `Storage=` 决定 journal 存在哪里（也可以用命令行参数或配置覆盖）：

| `Storage=` 值 | 行为 |
|---|---|
| `volatile` | 只写 `/run/log/journal`，重启就清空，适合内存盘或临时系统 |
| `persistent` | 写 `/var/log/journal`；目录不存在时自动创建；重启后保留 |
| `auto`（多数系统默认） | `/var/log/journal` 存在就落盘，否则只写内存 |

因此你可能会看到：`/var/log/journal` 不存在，但 `journalctl` 仍有本次启动的日志；重启后这些日志消失。这不是故障，是默认的 volatile/auto 行为。

实验：把 `log01` 等机器的 journal 改为持久化，并限制占用：

```bash
# 1) 建立持久化目录；所有权和 ACL 交给 systemd-tmpfiles 处理
sudo mkdir -p /var/log/journal
sudo systemd-tmpfiles --create --prefix /var/log/journal

# 2) 写一个 drop-in，避免直接改发行版带来的主配置文件
sudo install -d -m 0755 /etc/systemd/journald.conf.d
sudo tee /etc/systemd/journald.conf.d/60-lab.conf >/dev/null <<'EOF'
[Journal]
Storage=persistent
# 持久化 journal 最多占 500M；同时给文件系统至少保留 1G
SystemMaxUse=500M
SystemKeepFree=1G
# 运行时（/run）最多 200M
RuntimeMaxUse=200M
# 保留 30 天；超过配额时更早的条目先被回收
MaxRetentionSec=30d
EOF

# 3) 重启 journald 让配置生效；这个操作不会重启其他服务
sudo systemctl restart systemd-journald

# 4) 验证目录、权限和实际生效配置
ls -ld /var/log/journal
systemd-analyze cat-config systemd/journald.conf | tail -n 25
journalctl --disk-usage
```

预期结果：

- `/var/log/journal` 的所有者一般是 `root:systemd-journal`，带 setgid 位（形如 `drwxr-sr-x`）。
- `systemd-analyze cat-config systemd/journald.conf` 显示的配置中包含 `Storage=persistent`、`SystemMaxUse=500M`。
- 重启一次实验机后，`journalctl --list-boots` 能看到至少两条启动记录，且 `journalctl -b -1` 仍能读到上次启动的日志。

**让普通用户也能看日志：**

```bash
# 只在需要时把自己加入 systemd-journal 组；重新登录后生效
sudo usermod -aG systemd-journal "$USER"
id "$USER"
# 查看 /var/log/journal 的权限；不要为了方便直接 chmod 777
```

`journalctl` 也可通过 `-D` 读其他目录的 journal，用于把崩溃机器的日志盘挂到救援系统上查看：

```bash
sudo journalctl -D /mnt/rescue/var/log/journal -n 100 --no-pager
```

### 2.3 清理、轮转与配额

清理优先用 journalctl 自己的回收命令，不要手动 `rm` 正在被写入的文件：

```bash
# 删除 14 天前的归档日志，使总占用不超过 400M（二者可一起用；只会回收归档文件）
sudo journalctl --vacuum-time=14d
sudo journalctl --vacuum-size=400M

# 保留最近 8 个归档文件
sudo journalctl --vacuum-files=8

# 触发一次轮转；随后可回收旧归档
sudo journalctl --rotate
sudo journalctl --vacuum-size=400M

# 检查 journal 文件完整性（发现损坏时再考虑重建；日常不必手删）
sudo journalctl --verify
```

几个容易混淆的点：

- `SystemMaxUse=` 管的是 `/var/log/journal` 的持久化占用；`RuntimeMaxUse=` 管的是 `/run/log/journal`。配置了限制后，journald 会自行淘汰旧数据，不需要依赖 cron 才能生效。
- `--vacuum-size` 是“尽量压到这么小”，可能保留少量活动文件；它不等于 `rm -rf`。
- 当文件系统剩余空间低于 `SystemKeepFree` 时，journald 会优先让出空间，而不是写满根分区；但整台机器的磁盘仍然要单独监控。
- 修改配置后务必检查 `journalctl --disk-usage` 和 `df -h /`。
- 生产环境如果多人排障，可以把 journal 转发到远端集中查看；但不要为了“省空间”把 `Storage` 改成 `none` 或频繁清空，否则故障复盘时没有证据。

---

## 3. rsyslog：本机文件、远程日志与 logrotate

### 3.1 安装与基本检查

Rocky Linux 10 最小化安装有时没有 rsyslog；Ubuntu 24.04 服务器通常自带。两边服务名相同：

```bash
# [Rocky]
sudo dnf install -y rsyslog
sudo systemctl enable --now rsyslog

# [Ubuntu]
sudo apt update
sudo apt install -y rsyslog
sudo systemctl enable --now rsyslog

# 两边通用
systemctl status rsyslog --no-pager
sudo rsyslogd -v | head -n 5
sudo /usr/sbin/rsyslogd -N1
```

`rsyslogd -N1` 只检查配置语法然后退出，不修改正在运行的服务；看到 `End of config validation run. Bye.` 且退出码为 0，通常说明配置可解析。它会打印版本号，`-N1` 不等于“功能语义完全正确”，但能抓住大部分语法和 include 错误。

### 3.2 facility 与 severity

rsyslog 的每条消息带两个重要字段：

- **facility（来源类别）**：`kern` 内核、`user` 用户进程、`mail` 邮件、`daemon` 守护进程、`auth`/`authpriv` 认证、`syslog` 系统日志、`cron`、`local0`～`local7` 本地自定义。
- **severity（严重级别，数字越小越严重）**：

| 数字 | 名称 | 含义 |
|---:|---|---|
| 0 | `emerg` | 系统不可用 |
| 1 | `alert` | 必须立刻处理 |
| 2 | `crit` | 严重错误 |
| 3 | `err` | 错误 |
| 4 | `warning` | 警告 |
| 5 | `notice` | 正常但重要 |
| 6 | `info` | 一般信息 |
| 7 | `debug` | 调试信息 |

选择器写法是 `facility.severity`。例如 `local0.err` 匹配 local0 的 err、crit、alert、emerg；`*.info` 匹配所有 facility 的 info 及以上，不包含 debug。`none` 表示排除该类别；`=` 表示只匹配恰好该级别（如 `local0.=err`）。

### 3.3 本机规则实验：为 local0 单独建文件

不要先改主配置；用 drop-in 更清晰，也方便回滚。两台发行版的 `/etc/rsyslog.conf` 都会包含 `/etc/rsyslog.d/*.conf`。

```bash
sudo tee /etc/rsyslog.d/60-lab-local.conf >/dev/null <<'EOF'
# 把 local0 的 notice 及以上写进独立文件
local0.*    /var/log/lab-app.log
EOF

sudo /usr/sbin/rsyslogd -N1
sudo systemctl restart rsyslog

# 产生一条测试日志；logger 的 -p 指定 facility.severity
logger -p local0.notice -t labapp "local lab log test at $(date '+%F %T')"

# 两边都可以看这个文件
sudo tail -n 3 /var/log/lab-app.log
```

预期能看到类似：

```text
Dec 25 18:30:01 web01 labapp: local lab log test at 2026-12-25 18:30:01
```

`logger` 默认还会把同一条消息交给发行版默认规则，所以它通常也同时出现在 `/var/log/messages` 或 `/var/log/syslog`；这是正常的，不代表你写错。若希望 local0 **只**写入专属文件、不再落默认文件，可以在规则后加 `& stop`，但这样它也不会继续走后面的转发规则；本实验要保留转发，因此不加 `stop`。

验证优先级过滤：

```bash
logger -p local0.debug -t labapp "this debug message should not reach local0.* if only info+ is matched"
# local0.* 中 * 表示所有级别，所以上面这条其实也会进 lab-app.log；若改为 local0.info 才会过滤掉 debug
```

> 小结：`*` 是“所有级别”，不是“info 及以上”。想过滤低级别日志，要显式写 `local0.info`、`local0.err` 等。

### 3.4 把日志发到中心服务器（TCP 514）

目标：`client01`（也可以是任意实验客户端）把日志发到 `log01` 的 `/var/log/lab-remote.log`。先在 `log01` 上操作。

**服务端 `log01`：**

```bash
# 1) 确保 rsyslog 已安装并运行
systemctl is-active rsyslog

# 2) 配置接收 TCP 514 的输入，并把消息写到固定文件
sudo tee /etc/rsyslog.d/90-lab-remote.conf >/dev/null <<'EOF'
module(load="imtcp")
input(type="imtcp" port="514" ruleset="labRemote")

# 固定文件名，避免让不可信客户端的主机名/程序名参与路径拼接
ruleset(name="labRemote") {
    action(type="omfile"
           file="/var/log/lab-remote.log"
           fileCreateMode="0640"
           dirCreateMode="0750")
}
EOF

sudo /usr/sbin/rsyslogd -N1
sudo systemctl restart rsyslog
ss -lntp | grep ':514'

# 3) 只允许 192.168.10.0/24 访问 TCP 514
# [Rocky] firewalld
sudo firewall-cmd --permanent --add-rich-rule='rule family="ipv4" source address="192.168.10.0/24" port port="514" protocol="tcp" accept'
sudo firewall-cmd --reload
sudo firewall-cmd --list-rich-rules

# [Ubuntu] ufw；先确认 ufw 处于 active，否则规则不会生效
sudo ufw allow from 192.168.10.0/24 to any port 514 proto tcp comment 'lab rsyslog'
sudo ufw status numbered
```

预期：`ss -lntp` 能看到 `rsyslogd` 在 `0.0.0.0:514` 或 `[::]:514` 监听（具体显示取决于 IPv6 设置）；防火墙只对实验网段放行。若 514 已被其他程序占用，先查清再改端口，不要两个服务抢同一端口。

**客户端 `client01`：**

```bash
sudo tee /etc/rsyslog.d/90-lab-forward.conf >/dev/null <<'EOF'
# 把所有 facility 的消息通过 TCP 转发到 log01；本地规则继续生效
*.* action(type="omfwd"
           target="192.168.10.55"
           port="514"
           protocol="tcp"
           queue.type="LinkedList"
           queue.filename="lab_fwd"
           queue.maxdiskspace="100m"
           queue.highwatermark="6000"
           queue.lowwatermark="3000"
           queue.saveonshutdown="on"
           action.resumeRetryCount="-1")
EOF

sudo /usr/sbin/rsyslogd -N1
sudo systemctl restart rsyslog

# 生成一条带独特标记的测试消息
logger -p local0.notice -t lab-forward "remote-test-$(date +%s)"
```

回到 `log01` 查看：

```bash
sudo tail -n 5 /var/log/lab-remote.log
# 预期包含 client01 的主机名/来源信息，以及 remote-test-<时间戳>
ls -l /var/log/lab-remote.log
```

**关于队列：**上面客户端配置使用了磁盘辅助队列（`queue.filename="lab_fwd"`，实际目录由 rsyslog 的全局 `workDirectory` 决定，常见是 `/var/spool/rsyslog`）。网络短暂中断时消息可排进队列，恢复后继续发送；`action.resumeRetryCount="-1"` 表示保持重试。实验若不需要断网缓存，可删去队列参数，把 action 简化成 `action(type="omfwd" target="192.168.10.55" port="514" protocol="tcp")`。队列目录必须有 rsyslog 可写权限；如果 `rsyslogd -N1` 报队列路径错误，检查服务日志。

**别让日志服务器变成日志环：** 只在客户端放 `/etc/rsyslog.d/90-lab-forward.conf`，不要把同样的转发配置复制到 `log01`。同理，如果服务器也接收自己的日志，不要把“转发到本机自己”的规则和“接收远端”的规则配成互相循环。

**安全提醒（重要）：**

- 上面的 514/TCP 是**明文、无客户端身份认证**的：任何能连上 514 的主机都可以伪造 syslog 消息；中间网络也能看到内容并篡改。
- 只适合隔离的实验/管理网。生产环境至少用防火墙限制源地址，并考虑 rsyslog TLS（`ossl`/`gtls` 证书驱动）或把日志走 VPN/专线。不要在公网防火墙开放 514。
- 固定写到 `/var/log/lab-remote.log` 是为了避免按不可信 `%HOSTNAME%`/`%PROGRAMNAME%` 动态生成路径导致的路径穿越或目录爆炸风险；确需按主机分文件时，应设计字符白名单与目录权限，而不是直接使用原始输入。
- 日志文件里可能有用户名、命令、路径甚至令牌；控制 `/var/log/lab-remote.log` 的读权限，不要把该文件放进公开 Web 目录。

### 3.5 logrotate：让日志有边界

rsyslog 自己不会自动把 `/var/log/lab-app.log` 或 `/var/log/lab-remote.log` 无限增长的问题解决掉；需要轮转。系统通常已为发行版默认日志配置了 `/etc/logrotate.d/rsyslog`，我们只新增一个独立规则文件：

```bash
sudo tee /etc/logrotate.d/lab-logs >/dev/null <<'EOF'
/var/log/lab-app.log /var/log/lab-remote.log {
    weekly
    rotate 8
    maxsize 50M
    missingok
    notifempty
    compress
    delaycompress
    create 0640 root root
    sharedscripts
    postrotate
        /usr/bin/systemctl kill -s HUP rsyslog.service >/dev/null 2>&1 || true
    endscript
}
EOF

# 只做语法/动作预演，不改动真实文件（-d = debug/dry run）
sudo logrotate -d /etc/logrotate.d/lab-logs

# 在实验里强制转一次，观察新文件和旧文件是否出现
sudo logrotate -f /etc/logrotate.d/lab-logs
ls -l /var/log/lab-app.log*
sudo tail -n 3 /var/log/lab-app.log
```

关键指令解释：

| 指令 | 作用 |
|---|---|
| `weekly` / `daily` | 轮转周期；通常配合 cron 或 systemd timer 的每日执行 |
| `rotate 8` | 保留 8 个历史副本；旧副本再超出会被删除 |
| `maxsize 50M` | 达到 50M 时即使没到周期也提前轮转；需配合轮转任务的执行频率 |
| `missingok` / `notifempty` | 文件不存在不报错；空文件不转 |
| `compress` / `delaycompress` | 压缩旧文件；最近一个归档先不压缩，减少刚转完时的兼容问题 |
| `create 0640 root root` | 新文件权限和所有者；应与 rsyslog 运行身份可写相匹配（rsyslog 在本实验以 root 写） |
| `postrotate ... HUP` | 让 rsyslog 关闭旧文件句柄并重新打开；否则可能继续写旧 inode |

确认触发者：

```bash
systemctl list-timers --all | grep -i logrotate || true
ls -l /etc/cron.daily/logrotate 2>/dev/null || true
```

有的 Ubuntu 安装由 `logrotate.timer` 触发，有的 Rocky 由 `cron.daily` 触发，具体以你的机器为准。最后，不要手工删除仍在写的日志而不通知写进程；不要用 `copytruncate` 作为所有日志的默认，因为它存在“复制后、截断前”的写入窗口，可能丢失日志；只有在程序不支持重新打开文件时才作为权衡使用。

---

## 4. NFS：让多台主机共享一个目录

### 4.1 先理解 NFS 的几种版本和端口

| 版本 | 特点 | 端口/依赖 |
|---|---|---|
| NFSv3 | 老系统常见；依赖 rpcbind、mountd、statd、lockd 等 RPC 服务 | TCP/UDP 111、2049，以及 mountd 和其他 RPC 端口 |
| NFSv4 / v4.1 / v4.2 | 现代 Linux 默认；协议本身使用 TCP 2049；内置文件锁；路径以伪文件系统表示 | NFSv4.2 仅需 TCP 2049；`showmount`、NFSv3 兼容仍可能需要 111 和 20048 |
| `sec=sys` | 默认认证方式，依赖 AUTH_SYS 和客户端 UID/GID 数值映射 | 不做用户身份证明，也不加密传输 |
| `sec=krb5` 等 | 用 Kerberos 做认证，可选完整性和加密 | 需要配置 Kerberos，超出本篇范围 |

**核心概念：**

- **服务端导出（export）**：`/etc/exports` 中一句“哪个目录给哪些客户端、什么权限”。
- **客户端挂载（mount）**：把 `nfs01:/srv/nfs/share` 挂到本地 `/mnt/nfs-share`。
- **UID/GID 映射**：`sec=sys` 下，客户端进程的 UID/GID 被服务端按数值判断权限。因此本实验在两台机器上创建**相同的 UID/GID** 的 `nfsuser`，否则“在客户端能写、在服务端看起来是另一个用户”很容易让人困惑。
- **root_squash**：客户端以 root（UID 0）写入时，被映射为匿名用户 `nobody`（通常 UID 65534），所以 root 不能凭借本地特权修改服务端文件。这是默认保护，不要随意关掉。
- **all_squash**：所有客户端用户都映射为匿名用户；适合只读公共目录，不适合需要保留属主的可写共享。

### 4.2 安装与检查

```bash
# [Rocky] 服务端和客户端都用 nfs-utils，还提供 rpcbind、showmount 等工具
sudo dnf install -y nfs-utils

# [Ubuntu] 服务端包叫 nfs-kernel-server；客户端包叫 nfs-common
sudo apt update
sudo apt install -y nfs-kernel-server     # 只在 nfs01 上
sudo apt install -y nfs-common            # 只在 client01 上；服务端通常已依赖它

# 服务端：服务名在两个发行版都叫 nfs-server.service
systemctl status nfs-server --no-pager
# 注意：Ubuntu 上不是 nfs-kernel-server.service，这是软件包名不是服务名

# 检查 NFS 工具
exportfs -V
showmount --help | head -n 3
```

如果 `systemctl status nfs-server` 显示 inactive，并不代表软件坏了，只是还没启用；下面在服务端启用。

### 4.3 服务端 `nfs01`：创建用户、目录和导出

以下操作在 `nfs01`（192.168.10.56）执行。

**第 1 步：创建实验用户（两台 NFS 机器都做）**

```bash
# 先确认 1500/1500 没被占用；若已被占用，选一个空闲 UID/GID，并在两台机器上保持一致
getent passwd 1500 || true
getent group 1500 || true

getent group nfsuser >/dev/null || sudo groupadd -g 1500 nfsuser
getent passwd nfsuser >/dev/null || sudo useradd -u 1500 -g 1500 -m -s /bin/bash nfsuser
id nfsuser
# 预期 uid=1500(nfsuser) gid=1500(nfsuser) groups=1500(nfsuser)
```

**第 2 步：创建导出目录**

```bash
sudo install -d -o nfsuser -g nfsuser -m 2775 /srv/nfs/share
# 2775 中开头的 2 是 setgid：在该目录中新建的文件/目录默认继承 nfsuser 组
printf 'NFS lab share on %s\n' "$(hostname)" | sudo tee /srv/nfs/share/README >/dev/null
sudo chown nfsuser:nfsuser /srv/nfs/share/README
sudo chmod 0644 /srv/nfs/share/README
ls -ld /srv/nfs/share
```

**第 3 步：SELinux 上下文（Rocky；Ubuntu 默认不是 SELinux）**

Rocky 10 安装器如果开启了 SELinux Enforcing，`/srv/nfs/share` 默认类型通常不是 `nfs_export_t`，NFS 客户端挂载后可能看到 `Permission denied`，而服务日志里出现 AVC 拒绝。正确做法是打标签，不是关闭 SELinux：

```bash
# 仅在 Rocky 上需要；若系统没装 semanage：
# sudo dnf install -y policycoreutils-python-utils

getenforce 2>/dev/null || true
if command -v semanage >/dev/null 2>&1 && [ "$(getenforce 2>/dev/null || true)" != "Disabled" ]; then
  sudo semanage fcontext -a -t nfs_export_t "/srv/nfs/share(/.*)?" \
    || sudo semanage fcontext -m -t nfs_export_t "/srv/nfs/share(/.*)?"
  sudo restorecon -Rv /srv/nfs/share
  ls -Zd /srv/nfs/share
fi
```

预期 `ls -Zd` 中带 `nfs_export_t`（例如 `system_u:object_r:nfs_export_t:s0`）。Ubuntu 上不执行这段，若命令不存在直接跳过即可。

**第 4 步：写导出规则并生效**

```bash
# 追加一行；存在则更新。确保客户端网段后紧跟左括号，中间没有空格
echo '/srv/nfs/share 192.168.10.0/24(rw,sync,root_squash,no_subtree_check)' | sudo tee -a /etc/exports

# 重新读取全部导出并显示结果（不会重启 nfs-server，对已有挂载影响小）
sudo exportfs -rav
sudo exportfs -v
```

预期 `exportfs -v` 出现：

```text
/srv/nfs/share   192.168.10.0/24(sync,wdelay,hide,no_subtree_check,sec=sys,rw,secure,root_squash,no_all_squash)
```

选项解释：

| 选项 | 作用 |
|---|---|
| `rw` | 客户端可读可写；只读共享用 `ro` |
| `sync` | 服务端把数据写入稳定存储后才回复，崩溃风险更小；性能略低于 `async` |
| `root_squash` | 把客户端 root 映射为匿名用户，默认且推荐；不要用 `no_root_squash` 除非你非常清楚后果 |
| `no_subtree_check` | 不逐级检查导出目录的父路径，减少重命名/删除时的兼容问题和开销；现代推荐显式写出 |
| `sec=sys` | 默认的 AUTH_SYS 认证；本实验使用，不要把这种导出直接暴露公网 |

**第 5 步：启动服务并放行防火墙（仅内网）**

```bash
sudo systemctl enable --now nfs-server
systemctl is-active nfs-server
sudo exportfs -v
sudo ss -lntp | grep ':2049' || true
sudo rpcinfo -p localhost | head -n 20

# [Rocky] firewalld：限制源地址为实验网段。
# nfs：NFSv4 的 2049/tcp；如 showmount 或 NFSv3 兼容需要，再放行 rpc-bind 与 mountd
sudo firewall-cmd --permanent --add-rich-rule='rule family="ipv4" source address="192.168.10.0/24" service name="nfs" accept'
sudo firewall-cmd --permanent --add-rich-rule='rule family="ipv4" source address="192.168.10.0/24" service name="rpc-bind" accept'
sudo firewall-cmd --permanent --add-rich-rule='rule family="ipv4" source address="192.168.10.0/24" service name="mountd" accept'
sudo firewall-cmd --reload
sudo firewall-cmd --list-rich-rules

# [Ubuntu] ufw：先确认 active
sudo ufw allow from 192.168.10.0/24 to any port 2049 proto tcp comment 'lab NFSv4'
sudo ufw allow from 192.168.10.0/24 to any port 111 proto tcp comment 'lab NFS rpcbind for showmount'
sudo ufw allow from 192.168.10.0/24 to any port 111 proto udp comment 'lab NFS rpcbind UDP'
sudo ufw allow from 192.168.10.0/24 to any port 20048 proto tcp comment 'lab NFS mountd for showmount'
sudo ufw allow from 192.168.10.0/24 to any port 20048 proto udp comment 'lab NFS mountd UDP'
sudo ufw status numbered
```

> 端口因环境而异：`rpcinfo -p localhost` 是判断 mountd、statd 等实际端口的依据。NFSv4.2 正常挂载主要依赖 TCP 2049；`showmount` 和 NFSv3 才额外依赖 rpcbind/mountd。若你只用 v4.2，完全可以不运行 `showmount`，在服务端用 `exportfs -v` 检查即可。不要为了一个 `showmount` 把一大段动态端口范围开到公网。

服务端本机快速自检：

```bash
sudo exportfs -v
cat /etc/exports
ss -lntp | grep -E ':(2049|111)\b' || true
```

### 4.4 客户端 `client01`：发现、挂载和验证

以下操作在 `client01`（192.168.10.20）执行。先确认已按 4.3 第 1 步创建同名同 UID/GID 的 `nfsuser`（`id nfsuser` 应为 1500/1500）。

```bash
# 1) 查看服务端导出了什么；这依赖 rpcbind/mountd（111、20048）可达
showmount -e 192.168.10.56
# 预期：Export list for 192.168.10.56: /srv/nfs/share 192.168.10.0/24

# 2) 创建挂载点并临时挂载
sudo mkdir -p /mnt/nfs-share
sudo mount -t nfs4 -o vers=4.2 192.168.10.56:/srv/nfs/share /mnt/nfs-share

# 3) 验证
findmnt /mnt/nfs-share
df -hT /mnt/nfs-share
ls -la /mnt/nfs-share
cat /mnt/nfs-share/README
```

预期 `findmnt` 显示 `FSTYPE nfs4`，`OPTIONS` 中包含 `vers=4.2` 和 `addr=192.168.10.56`；目录里能看到 `README`，所有者为 `1500` 对应的 `nfsuser`。

如果 `showmount -e` 超时，但临时挂载能成功，通常是 111/20048 被防火墙挡住；若两者都不通，先查服务端 `nfs-server` 状态、2049 监听、防火墙规则，再查客户端到服务端的网络。

**写入与 root_squash 实验：**

```bash
# 以普通 nfsuser 写入：两台机器 UID/GID 一致，目录 2775，允许写
sudo -u nfsuser -H bash -c 'printf "from %s at %s\n" "$(hostname)" "$(date -Is)" > /mnt/nfs-share/from-client01.txt'

sudo -u nfsuser -H cat /mnt/nfs-share/from-client01.txt
ls -ln /mnt/nfs-share

# 以 root 写入：应失败（Permission denied），因为 root_squash 把 root 映射成 nobody
sudo bash -c 'echo root-should-fail > /mnt/nfs-share/root-test.txt'; echo "exit=$?"
```

预期：`from-client01.txt` 能成功创建，属主在服务端客户端都显示为 `nfsuser` 或数值 1500；root 尝试写入返回 `Permission denied`。如果你希望 root 也能写，不要在实验里直接改 `no_root_squash`；更好的做法是让应用以正确的服务账户运行，或调整目录属组与 setgid 权限。

**写入 `/etc/fstab` 实现开机自动挂载：**

```bash
# 先备份再编辑
sudo cp -a /etc/fstab /etc/fstab.bak.$(date +%F-%H%M%S)
echo '192.168.10.56:/srv/nfs/share /mnt/nfs-share nfs4 vers=4.2,_netdev,noatime 0 0' | sudo tee -a /etc/fstab

# 不重启，按 fstab 验证；若未挂载则会挂上，已挂载不会重复挂
sudo mount -a
findmnt /mnt/nfs-share
```

- `_netdev` 告诉 systemd 这是网络文件系统，挂载依赖网络就绪；但对应用来说，还需要确保应用启动晚于挂载（例如应用程序的 systemd 单元设置 `After=remote-fs.target` 或挂载点依赖，或在应用内检查挂载）。
- `noatime` 避免每次读取都更新访问时间，减少元数据写入。
- 如果这台机器可能在 NFS 服务端不可用时照常启动（例如笔记本/边缘设备），可评估加入 `nofail`、`x-systemd.automount`，并把 `x-systemd.mount-timeout=30s` 一起考虑；但**关键业务数据目录**的 `nofail` 会让应用在没有数据盘的情况下启动，可能造成写入本地空目录，必须配套应用健康检查和告警。

**卸载与清理（实验结束或维护前）：**

```bash
# 若提示 target is busy，先找出占用进程，不要一上来就 lazy umount
sudo lsof +D /mnt/nfs-share 2>/dev/null || true
sudo fuser -vm /mnt/nfs-share 2>/dev/null || true
# 让使用该目录的进程停止后：
sudo umount /mnt/nfs-share
# 若确实卡在已失效的服务端，最后手段是 umount -l；它会立即“摘除”目录树但未必释放资源，可能仍有 I/O 挂起，优先恢复服务端
```

维护后确认 `findmnt /mnt/nfs-share` 为空、`/etc/fstab` 已移除或注释对应行。

### 4.5 NFS 安全选项与只读公共共享示例

假设 `nfs01` 还要导出一个给全实验网段只读的公共目录：

```bash
sudo install -d -o root -g root -m 0755 /srv/nfs/public
echo 'public readonly file' | sudo tee /srv/nfs/public/README >/dev/null
sudo chmod 0644 /srv/nfs/public/README
# SELinux 环境同样执行 fcontext/restorecon，把路径换成 /srv/nfs/public
echo '/srv/nfs/public 192.168.10.0/24(ro,sync,all_squash,anonuid=65534,anongid=65534,no_subtree_check)' | sudo tee -a /etc/exports
sudo exportfs -rav
sudo exportfs -v
```

| 选项 | 推荐场景 | 说明 |
|---|---|---|
| `root_squash` | 默认所有可写共享 | 客户端 root 被映射为匿名，防止客户端管理员直接以 root 写服务端文件 |
| `all_squash` | 公共只读或上传到隔离目录 | 所有客户端用户都被映射为匿名用户；写入时属主会变成 `nobody`，会丢失用户属主 |
| `no_root_squash` | 极少数受控场景（如某些受信任的备份软件、特定集群） | 客户端 root 可享服务端 root 权限；一旦客户端被入侵，服务端文件也危险；本教程不使用 |
| `ro` | 公共资料、镜像仓库、只读配置 | 只读共享从根源上减少误写；可写需求不要为了方便整个目录 `rw` |
| `sec=krb5p` | 需要认证、完整性、加密的内网 | 需要 Kerberos 基础设施；`sec=sys` 不等于加密，不要把 NFS 暴露在不可信网络 |
| 精确 IP 或网段 | 导出访问控制 | 不要写 `*`；客户端 IP 来自网络层，仍应配合防火墙做最小放行 |

另外：

- NFSv4 默认在服务端本地文件系统层面校验权限；不要在服务端把导出目录 chmod 777 来“解决”权限问题。
- 不要同时用 firewalld 和 ufw 两套防火墙“双重管理”，也不要在一台机器上同时启用二者作为常规做法；按发行版默认选择一套。
- NFS 没有内置跨主机的数据复制或自动故障切换。NFS 服务端是单点，要做高可用需要额外方案（如 DRBD、集群文件系统或云文件服务），不能靠 `lsyncd` 替代。
- NFSv4 的 ID 映射域 `/etc/idmapd.conf` 在用户/组名不一致时才会显得重要；本实验使用同名同 UID/GID 是最稳的起点。若出现 `nobody:nogroup`，先核对两端 `id nfsuser`、`getent passwd nfsuser`，再查 `/etc/idmapd.conf` 与 `rpc.idmapd`/`nfs-idmapd` 状态，不要直接 chmod 777。

### 4.6 autofs：按需自动挂载（可选）

`autofs` 在有人访问目标路径时才挂载，空闲一段时间后自动卸载，适合“很多 NFS 导出、不是每台机器每次都用”的场景。安装包在两个发行版都叫 `autofs`：

```bash
# [Rocky] sudo dnf install -y autofs
# [Ubuntu] sudo apt install -y autofs
sudo systemctl enable --now autofs

sudo mkdir -p /mnt/nfsauto
echo '/mnt/nfsauto /etc/auto.nfs' | sudo tee /etc/auto.master.d/nfs.autofs >/dev/null
echo 'share -fstype=nfs4,vers=4.2,rw,noatime 192.168.10.56:/srv/nfs/share' | sudo tee /etc/auto.nfs >/dev/null
sudo chmod 0644 /etc/auto.nfs

sudo systemctl restart autofs

# 访问前可能看不到子目录；触发后应自动挂载
ls /mnt/nfsauto/share
findmnt /mnt/nfsauto/share
```

预期：第一次 `ls` 时自动挂载并显示 `README`；一段时间无访问后，`findmnt` 可能不再显示。autofs 与 fstab 二选一，不要对同一目标路径同时配置两者。autofs 的卸载是自动的；不要在有人使用目录时手工重启 autofs。

---

## 5. 实时同步：rsync 定期增量、lsyncd 与 inotifywait

### 5.1 先明确目标：你在做的是“镜像”，不是“备份”，更不是“高可用”

| 方案 | 触发方式 | 典型延迟 | 是否会传播删除 | 是否提供历史版本 | 能否自动接管服务 |
|---|---|---:|---|---|---|
| `rsync + cron` | 每 N 分钟/每小时 | N 分钟量级 | 视 `--delete` 而定 | 默认没有；需另外设计版本目录/快照 | 不能 |
| `lsyncd` / `inotifywait + rsync` | 文件本地事件驱动 | 秒级（受 `delay`、队列影响） | 默认会（可配置） | 默认没有 | 不能 |
| 高可用集群/自动故障切换 | 复制 + 健康检查 + 选主 | 取决于复制方式 | 不适用于文件镜像 | 备份另算 | 能 |
| 数据库原生复制 | WAL/binlog 等 | 低 | 不适用 | 按备份策略 | 视方案而定 |

因此：

- **准实时同步**适合“静态网站文件、图片、上传附件、配置文本”等变化不快、可由源端重新生成的目录。
- 不适合直接同步正在写入的大型数据库文件、虚拟机磁盘、日志活跃文件；这类文件需要应用级复制、逻辑备份或崩溃一致的存储快照。
- `--delete` 会把源端删除/误删在一秒内传播到目标端。如果源端中勒索病毒，镜像会跟着被加密。请不要把目标端当作唯一副本。
- 本实验的“同步”是单向从 `web01` 到 `backup01`。不要在两台机器上同时双向运行互相的删除操作。

### 5.2 准备同步账号与目录（web01 与 backup01）

在 `web01`（源）和 `backup01`（目标）都执行，使用与 NFS 的 `nfsuser` 不冲突的 UID/GID：

```bash
# 先确认 1600/1600 空闲；被占用就选空闲值并在两台机器保持一致
getent passwd 1600 || true
getent group 1600 || true

getent group syncuser >/dev/null || sudo groupadd -g 1600 syncuser
getent passwd syncuser >/dev/null || sudo useradd -u 1600 -g 1600 -m -s /bin/bash syncuser
id syncuser
```

在 `web01` 上准备待同步目录：

```bash
sudo install -d -o syncuser -g syncuser -m 2775 /srv/app-data
sudo install -d -o syncuser -g syncuser -m 2775 /srv/app-data/pages
sudo install -d -o syncuser -g syncuser -m 2775 /srv/app-data/cache

sudo -u syncuser -H bash -c '
  echo "version 1 on $(hostname)" > /srv/app-data/app.txt
  echo "<h1>hello</h1>" > /srv/app-data/pages/index.html
  echo "cache-should-not-sync" > /srv/app-data/cache/junk.txt
  echo "temp-should-not-sync" > /srv/app-data/upload.tmp
'
find /srv/app-data -maxdepth 2 -printf '%M %u:%g %p\n'
```

在 `backup01` 上准备落点：

```bash
sudo install -d -o syncuser -g syncuser -m 0750 /srv/backup
sudo install -d -o syncuser -g syncuser -m 0750 /srv/backup/app-data
sudo -u syncuser -H ls -ld /srv/backup/app-data
```

两台机器都要安装 `rsync` 和 SSH 客户端：

```bash
# [Rocky] sudo dnf install -y rsync openssh-clients
# [Ubuntu] sudo apt install -y rsync openssh-client
rsync --version | head -n 1
```

### 5.3 配置免密 SSH 并手工跑第一遍 rsync

在 `web01` 上，以 `syncuser` 登录身份生成专用密钥。不要把私钥复制到 `backup01`：

```bash
sudo -iu syncuser
# 现在是 syncuser 的登录 shell；若已有同名密钥，不要覆盖
mkdir -p ~/.ssh && chmod 700 ~/.ssh
ssh-keygen -t ed25519 -N "" -C "lab-rsync-web01" -f ~/.ssh/id_ed25519
ssh-copy-id -i ~/.ssh/id_ed25519.pub syncuser@192.168.10.58
# ssh-copy-id 会询问 syncuser@192.168.10.58 的密码；输入 CHANGE_ME 或你实际设置的实验密码
exit
```

> `-N ""` 表示这把自动化密钥不设口令。它能被拿到这台机器文件的人直接使用，所以必须严格限制权限（私钥 600）、给 `syncuser` 最小目录权限、目标端可考虑在 `authorized_keys` 前加 `from=`、`command=` 等限制；更高级的方案可改用有口令的密钥配合 ssh-agent 或专用备份服务。生产环境不要直接用 root 做这种无口令密钥登录。

验证：

```bash
sudo -u syncuser -H ssh -i /home/syncuser/.ssh/id_ed25519 \
  -o BatchMode=yes -o StrictHostKeyChecking=accept-new syncuser@192.168.10.58 hostname
# 预期返回 backup01；BatchMode=yes 下如果仍需密码会直接失败，便于暴露问题而非卡在交互
```

先做一次**只读预演**，确认要发什么、要删什么：

```bash
sudo -u syncuser -H rsync -aHAX \
  --delete --exclude='/cache/' --exclude='*.tmp' \
  --dry-run --itemize-changes \
  /srv/app-data/ syncuser@192.168.10.58:/srv/backup/app-data/
```

看懂参数：

| 参数 | 作用 |
|---|---|
| `-a` | 归档模式，递归并保留权限、时间、属主/属组、符号链接等；`-a` 已包含 `-r -l -p -t -g -o -D` |
| `-H` | 保留硬链接关系；没有硬链接的数据可省略 |
| `-A` / `-X` | 保留 ACL / 扩展属性；目标文件系统需支持（xfs/ext4 一般支持） |
| `--delete` | 让目标端与源端一致：**删除目标端多余文件**；不用它则只是增量复制/覆盖，不做镜像清理 |
| `--exclude` | 不同步匹配项；本例排除根目录下的 `cache/` 和任意层级的 `*.tmp` |
| `--dry-run` | 只显示要做什么，不真正修改 |
| `--itemize-changes` | 逐项显示变化类型，便于核对 |

**路径末尾的斜杠很关键：**`/srv/app-data/` 表示“复制这个目录里的内容到目标”；`/srv/app-data` 无斜杠通常会在目标下再创建一层 `app-data`。本教程目标端已经创建 `/srv/backup/app-data`，所以源路径用尾斜杠、目标路径用 `.../app-data/`。

确认预演输出只包含预期的 `app.txt`、`pages/`，不含 `cache/` 和 `*.tmp` 后，去掉 `--dry-run` 真正执行：

```bash
sudo -u syncuser -H rsync -aHAX \
  --delete --exclude='/cache/' --exclude='*.tmp' \
  --itemize-changes \
  /srv/app-data/ syncuser@192.168.10.58:/srv/backup/app-data/

# 在 web01 上远程查看目标
sudo -u syncuser -H ssh -o BatchMode=yes syncuser@192.168.10.58 \
  'find /srv/backup/app-data -maxdepth 2 -printf "%M %u:%g %p\n"'
```

预期目标出现 `app.txt`、`pages/index.html`，没有 `cache/` 与 `upload.tmp`。再次执行同一条 rsync，传输量应该很小（`--itemize-changes` 基本没有输出或只有目录时间等少量变化），这就是增量传输。修改 `app.txt` 后再跑一次，只更新这个文件。

### 5.4 用 cron 每 5 分钟做一次“定期增量镜像”

对于大多数静态站点/配置目录，5 分钟一次的 `rsync + cron` 往往比 lsyncd 更简单：不常驻进程、不需要处理大量 inotify 事件，恢复和排障也直接。代价是 RPO（最多丢多少分钟数据）约为 5 分钟加传输时间。

**先写带锁的脚本，防止上一轮没跑完下一轮又来：**

```bash
sudo tee /usr/local/sbin/lab-rsync.sh >/dev/null <<'EOF'
#!/usr/bin/env bash
# 定期把 web01 的 /srv/app-data 镜像到 backup01；由 syncuser 的 crontab 条目调用
set -u
SRC="/srv/app-data/"
DEST="syncuser@192.168.10.58:/srv/backup/app-data/"
LOCK="/home/syncuser/lab-sync.lock"
TAG="lab-rsync"

if /usr/bin/flock -n "$LOCK" /usr/bin/rsync -aHAX \
    --delete --exclude='/cache/' --exclude='*.tmp' \
    "$SRC" "$DEST"; then
  /usr/bin/logger -t "$TAG" "rsync completed"
else
  rc=$?
  /usr/bin/logger -t "$TAG" "rsync skipped or failed, rc=$rc"
  exit "$rc"
fi
EOF
sudo chown root:root /usr/local/sbin/lab-rsync.sh
sudo chmod 0755 /usr/local/sbin/lab-rsync.sh
```

**/etc/cron.d 文件由 root 所有、权限 0644，文件名不要带点；最后必须有换行，否则最后一行可能不执行：**

```bash
sudo tee /etc/cron.d/lab-rsync >/dev/null <<'EOF'
SHELL=/bin/bash
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
MAILTO=""
*/5 * * * * syncuser /usr/local/sbin/lab-rsync.sh
EOF
sudo chown root:root /etc/cron.d/lab-rsync
sudo chmod 0644 /etc/cron.d/lab-rsync
```

检查 cron 服务（名称不同）并先手动运行脚本：

```bash
# [Rocky]
systemctl is-active crond
# [Ubuntu]
systemctl is-active cron

sudo -u syncuser -H /usr/local/sbin/lab-rsync.sh; echo "exit=$?"
journalctl -t lab-rsync -n 5 --no-pager
```

预期 `exit=0`，journal 中有 `rsync completed`。如果日志里出现跳过/失败，先处理 5.7 的问题；不要在失败状态上直接放给 cron。5 分钟后检查 `journalctl -t lab-rsync --since '-10 min' --no-pager` 应出现新的完成记录；如果 `MAILTO=""`，失败不会发邮件，生产环境应接入监控（检查最近成功时间、退出码、目标文件新鲜度）。

`flock -n` 表示拿不到锁就立刻返回，不等待；因此如果 watcher（5.5 节的任一方案）正在同步，cron 这一轮会记录 `skipped or failed, rc=1` 并退出，下一轮再试。这是有意的；若你只选一种方案，就不会有这种并发。

### 5.5 准实时方案 A：Ubuntu 24.04 的 lsyncd

**先说发行版现实：**

- Ubuntu 24.04 官方仓库提供 `lsyncd`，可直接 `apt install`。
- Rocky Linux 10 的 AppStream 和 EPEL 10 **目前不提供 lsyncd 软件包**；Rocky 官方文档说明在 Rocky 10 上需要源码构建，且 lsyncd 项目自 2024 年末起处于寻找维护者的状态。因此本教程不在 Rocky 10 上强行 `dnf install lsyncd` 或混用 EL9 的包；Rocky 10 请用 5.6 的 `inotifywait + rsync` 方案，或自行评估源码构建与后续维护风险。
- 其他发行版/版本（如 Rocky 9 + EPEL 9）可能有 lsyncd 包，本文不将旧版本行为当作 Rocky 10 的保证。

以下在 Ubuntu 24.04 的 `web01` 上执行，目标 `backup01` 可同为 Ubuntu 或 Rocky，只要能 SSH 和 rsync：

```bash
sudo apt update
sudo apt install -y lsyncd rsync openssh-client
sudo systemctl stop lsyncd 2>/dev/null || true
lsyncd --version || true
```

**把服务以 `syncuser` 身份运行**：默认系统单元可能以 root 运行，从而读 `/root/.ssh`，与本实验的 `syncuser` 密钥不一致。用 systemd drop-in 覆盖运行身份：

```bash
sudo systemctl edit lsyncd
```

在打开的编辑器中写入并保存：

```ini
[Service]
User=syncuser
Group=syncuser
```

然后创建日志目录并写配置：

```bash
sudo install -d -o syncuser -g syncuser -m 0750 /var/log/lsyncd

sudo tee /etc/lsyncd.conf >/dev/null <<'EOF'
-- lsyncd 配置是 Lua 语法；注释使用 --
settings {
    logfile      = "/var/log/lsyncd/lsyncd.log",
    statusFile   = "/var/log/lsyncd/lsyncd.status",
    pidfile      = "/var/log/lsyncd/lsyncd.pid",
    statusInterval = 10,
    maxProcesses = 4,
}

sync {
    default.rsyncssh,
    source    = "/srv/app-data/",
    host      = "192.168.10.58",
    targetdir = "/srv/backup/app-data/",
    delay     = 5,
    -- "running"：启动时不删除目标端已有文件，但运行期间源端删除会传播到目标端。
    -- 这样即使目标端已有手工放置的文件，也不会一启动就被清空；仍然请先备份目标端。
    delete    = "running",
    exclude   = { "cache", "*.tmp" },
    rsync = {
        archive    = true,
        hard_links = true,
        acls       = true,
        xattrs     = true,
        compress   = false,
        _extra     = { "--numeric-ids" },
    },
    ssh = {
        port         = 22,
        identityFile = "/home/syncuser/.ssh/id_ed25519",
        options      = { "BatchMode=yes", "StrictHostKeyChecking=accept-new" },
    },
}
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now lsyncd
systemctl status lsyncd --no-pager
```

配置要点：

- `settings` 是函数调用形式，不要写成旧版的 `settings = {}`。
- `default.rsyncssh` 使用 SSH 登录目标端，并在目标端用本地 `mv` 处理重命名，比普通 rsync 重新传整个文件更高效；它仍然通过 rsync 传文件。
- `host` 里没有写 `@`，因为进程已经是 `syncuser`，SSH 默认用户就是 `syncuser`；如需其他用户可写 `user@host` 并配置对应密钥。
- `identityFile` 指向 `syncuser` 的私钥；`options` 是传给 `ssh -o` 的选项表，`BatchMode=yes` 保证失败而不是等待输入。
- `exclude` 在 lsyncd 中使用自己的匹配规则，不是直接传 `--exclude` 给 rsync；`cache` 会匹配路径中的该目录段，`*.tmp` 匹配临时文件。不要把 `--exclude` 写进 `rsync._extra`，那会与 lsyncd 的内部过滤方式冲突。
- `delete = "running"` 只影响运行期间；若你希望目标端完全镜像、启动时也清理目标端多余文件，可以改 `delete = true`，但必须先确定目标端没有需要保留的数据，且你已有独立备份。`delete = false` 则不传播删除，目标端会积累源端已删的文件。
- `delay = 5` 表示聚合事件约 5 秒后再同步，不是严格的 5 秒实时保证；大批文件或大文件会更久。
- 不要用 `nodaemon = true` 去和 systemd 的服务类型对抗；让发行版单元管理守护进程即可（`systemctl edit` 只覆盖用户/组）。

**验证：**

```bash
# 等几秒后看日志和状态
sudo -u syncuser -H tail -n 30 /var/log/lsyncd/lsyncd.log
sudo -u syncuser -H cat /var/log/lsyncd/lsyncd.status

# 在源端修改一个文件，再创建一个应被排除的临时文件
sudo -u syncuser -H bash -c 'echo "change at $(date -Is)" >> /srv/app-data/app.txt; echo temp > /srv/app-data/again.tmp; echo cache > /srv/app-data/cache/more.txt'
sleep 10

# 在目标端核对：app.txt 已更新；again.tmp 与 cache/ 不应出现
sudo -u syncuser -H ssh -o BatchMode=yes syncuser@192.168.10.58 \
  'tail -n 2 /srv/backup/app-data/app.txt; find /srv/backup/app-data -name "*.tmp" -o -path "*/cache/*"'
# find 预期无输出

# 测试删除传播（仅实验；确认目标端无其他需要保留的文件）
sudo -u syncuser -H rm /srv/app-data/upload.tmp 2>/dev/null || true
sudo -u syncuser -H rm /srv/app-data/pages/index.html
sleep 10
sudo -u syncuser -H ssh -o BatchMode=yes syncuser@192.168.10.58 \
  'test ! -e /srv/backup/app-data/pages/index.html && echo "delete propagated as expected"'
```

> 说明：`upload.tmp` 本来就被排除，删除它不会触发目标端任何变化；真正验证删除传播的是删除 `pages/index.html`。恢复这个文件：在源端重新写入即可，或按 5.7 从备份恢复。

若 `lsyncd` 启动失败，先看 `journalctl -u lsyncd -n 50 --no-pager`，再核对：`syncuser` 能否读源目录、私钥是否 600、能否 `ssh` 到目标、配置里的 Lua 逗号/大括号是否正确（`lsyncd -nodaemon /etc/lsyncd.conf` 在实验终端可帮助观察输出；不要同时在 systemd 单元运行时再起一个占用同一日志/锁的实例）。

### 5.6 准实时方案 B：Rocky 10（或任意发行版）用 inotifywait + rsync

思路：`inotifywait` 递归监听 `/srv/app-data` 的文件事件；每收到一个事件就尝试加锁并调用一次 rsync。事件风暴时，rsync 串行执行且 `flock -n` 防止并发堆积，事件队列里的后续事件会在之后继续触发；再加 5.4 的 cron 作为兜底，保证即使漏了事件，最多约 5 分钟也会补齐。这是“准实时 + 定期对账”的组合，不是严格的实时复制。

**安装：**

```bash
# [Ubuntu]
sudo apt install -y inotify-tools rsync openssh-client

# [Rocky] inotify-tools 在 EPEL 10 中，不在基础 AppStream；先安装并启用 EPEL
sudo dnf install -y epel-release
sudo dnf makecache
sudo dnf install -y inotify-tools rsync openssh-clients
rpm -q inotify-tools
command -v inotifywait
```

若 `dnf install inotify-tools` 失败，先检查 `dnf repolist` 是否有 `epel`，而不是从不可信站点下载 RPM。Rocky 10 官方仓库是否启用 CRB 依镜像而异；EPEL 的完整依赖可能需要 CRB，遇到依赖错误按 Rocky 官方 EPEL 文档启用 CRB 后再试。

**写监听脚本（以 root 所有、syncuser 执行）：**

```bash
sudo tee /usr/local/sbin/lab-watch-sync.sh >/dev/null <<'EOF'
#!/usr/bin/env bash
# 监听 /srv/app-data 并串行触发 rsync；由 lab-watch-sync.service 以 syncuser 运行
set -u
SRC="/srv/app-data/"
DEST="syncuser@192.168.10.58:/srv/backup/app-data/"
LOCK="/home/syncuser/lab-sync.lock"
TAG="lab-watch-sync"

# 先做一次启动同步，补齐服务停止期间错过的事件
if /usr/bin/flock -n "$LOCK" /usr/bin/rsync -aHAX \
    --delete --exclude='/cache/' --exclude='*.tmp' "$SRC" "$DEST"; then
  /usr/bin/logger -t "$TAG" "startup sync ok"
else
  /usr/bin/logger -t "$TAG" "startup sync failed or busy, rc=$?"
fi

# 监听事件；close_write 在文件关闭写入后到达，attrib 覆盖 chmod/chown 等变化
/usr/bin/inotifywait -m -r -q \
  -e close_write,create,delete,move,attrib \
  --format '%w%f' "$SRC" |
while IFS= read -r changed; do
  /usr/bin/logger -t "$TAG" "event: $changed"
  if /usr/bin/flock -n "$LOCK" /usr/bin/rsync -aHAX \
      --delete --exclude='/cache/' --exclude='*.tmp' "$SRC" "$DEST"; then
    /usr/bin/logger -t "$TAG" "event sync ok"
  else
    rc=$?
    /usr/bin/logger -t "$TAG" "event sync skipped or failed, rc=$rc"
  fi
done
EOF
sudo chown root:root /usr/local/sbin/lab-watch-sync.sh
sudo chmod 0755 /usr/local/sbin/lab-watch-sync.sh
```

注意：

- `inotifywait` 的管道右边是 `while` 循环；每个事件期间 `rsync` 可能需要时间，期间新事件会排队，所以不会真正并发多个 rsync。
- 监听的是本地文件系统事件。若 `/srv/app-data` 本身是 NFS 挂载点，远程客户端写入产生的事件**不会**在本机 inotify 中触发；请不要把它当作 NFS 实时复制方案。对 NFS 可写共享，应使用备份/定期同步而不是依赖本机 inotify。
- 排除目录仍可能被 inotify 监听。如果 `cache/` 巨大，考虑把 cache 移出 `/srv/app-data`，或改用支持过滤监听的工具；否则大量事件会让脚本忙不过来。
- 事件同步 + 5.4 的 cron 对账可以同时启用；它们共享同一个 `/home/syncuser/lab-sync.lock`，所以不会同时写目标端。cron 在监听服务正常时也可能偶尔因锁冲突记录 skipped，下一轮会补上。

**创建 systemd 服务：**

```bash
sudo tee /etc/systemd/system/lab-watch-sync.service >/dev/null <<'EOF'
[Unit]
Description=Watch /srv/app-data and mirror with rsync
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=syncuser
Group=syncuser
ExecStart=/usr/local/sbin/lab-watch-sync.sh
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
EOF

sudo systemctl daemon-reload
sudo systemctl enable --now lab-watch-sync
systemctl status lab-watch-sync --no-pager
```

**验证：**

```bash
sudo -u syncuser -H bash -c 'echo "watch $(date -Is)" >> /srv/app-data/app.txt'
sleep 5
sudo -u syncuser -H ssh -o BatchMode=yes syncuser@192.168.10.58 \
  'tail -n 1 /srv/backup/app-data/app.txt'
journalctl -u lab-watch-sync -n 15 --no-pager
```

预期：目标端 `app.txt` 末行在几秒内出现 `watch ...`；`journalctl` 出现 `event:` 和 `event sync ok`。注意如果刚启动时 inotifywait 尚未建立监听（极短窗口），修改可能错过；这仍会被每 5 分钟的 cron 补齐，或在事件后继续触发。服务重启后脚本的启动同步也会补齐。

### 5.7 恢复、一致性和“同步不等于备份”

**恢复演练（至少做一次）：**

在实验里先人为删除源端的 `app.txt`，确认它已被传播删除；然后停止同步、恢复文件、再启动：

```bash
# 在 web01（源）上：先停止可能把恢复结果再次删除的同步触发源
sudo systemctl stop lab-watch-sync 2>/dev/null || true
sudo systemctl stop lsyncd 2>/dev/null || true

# 先看要恢复什么；不要在不清楚的情况下直接往源目录加 --delete
sudo -u syncuser -H rsync -aHAX --dry-run --itemize-changes \
  syncuser@192.168.10.58:/srv/backup/app-data/ /srv/app-data/

# 只恢复被误删的文件（示例）；生产环境先给源目录做快照/备份
sudo -u syncuser -H rsync -aHAX \
  syncuser@192.168.10.58:/srv/backup/app-data/app.txt /srv/app-data/

# 校验后重新启动 watcher；lsyncd 若你没有安装则命令不存在，可忽略
sudo systemctl start lab-watch-sync 2>/dev/null || true
sudo systemctl start lsyncd 2>/dev/null || true
sudo -u syncuser -H cat /srv/app-data/app.txt
```

注意恢复方向：命令结尾目的路径是**本机源目录**时，前面的 `syncuser@backup01:...` 是远端源；不要把本地/远端写反，否则可能用空目录覆盖备份。

**一致性要点：**

1. **停写或应用配合**：文件同步看到的是一连串文件状态，不是数据库事务。对一组相关文件，rsync 可能在 A 文件已更新、B 文件还是旧版时读取，产生跨文件不一致；lsyncd 只保证事件被聚合，不保证业务一致。对数据库，使用 `mysqldump --single-transaction`/`pg_dump` 等逻辑备份或存储快照，再把备份文件纳入 `rsync`。
2. **不要直接同步正在写的数据库数据目录、虚拟机磁盘、活跃日志文件**。数据库的 `.ibd`/WAL、VM 的 qcow2 在写入过程中被复制，即使文件系统层看似成功，也不保证可恢复。
3. **锁文件和应用版本**：如果应用发布时先删旧文件再写新文件，镜像可能短暂缺失；用原子改名（写临时文件后 `mv`）和 `delay` 可减少窗口，但不能消除所有竞态。对发布目录，可发布到版本目录再原子切换符号链接。
4. **`--delete` 的网络/权限错误**：rsync 在源端读取失败或目标端部分写入时通常返回非零并保留部分结果。务必检查退出码，不要只看到 cron 没报错就以为成功；监控目标端文件数和最近成功时间。
5. **历史版本**：镜像只保留“现在”。要能回滚到昨天的版本，可额外用 `rsync --link-dest` 做硬链接快照、`restic`/`borg` 等去重备份，或虚拟机/存储快照；也可以至少定期把 `/srv/backup/app-data` 复制到离线介质，并限制删除权限。不要把版本目录放在源端同步目录内再用 `--delete` 同步它。
6. **3-2-1 原则**：至少 3 份数据、2 种介质、1 份异地/离线；对勒索软件，至少要有一份不可由源端直接写入的副本。实时镜像会让源端错误和恶意修改快速复制到目标端，这跟备份的目标相反。
7. **测试恢复**：每季度或每次重大变更后做恢复演练，记录 RPO（可能丢多少时间的数据）和 RTO（恢复要多久）。只验证“同步成功”不验证“能恢复”，等于没有备份。

### 5.8 大目录和性能注意事项

- `rsync` 首次全量会遍历文件，后续增量仍需扫描元数据；上百万小文件会消耗大量 inode 和元数据 I/O。可在业务低峰运行，使用 `--bwlimit=50M`（按需）限制带宽，`--delete-delay` 可把删除推迟到最后以减少源端扫描期间的空窗（但不能消除已删除传播）；是否使用要结合目标空间。
- `inotify` 默认 watch 数量有限，大目录可能导致 `inotifywait: watch limit reached`；在监控到错误后评估提高 `fs.inotify.max_user_watches` 或缩小同步范围。提高内核参数前了解内存成本，不要把它当作无限可扩展的实时同步方案。
- 海量小文件、频繁改名、大文件持续写入都不适合 lsyncd 式镜像；考虑应用层对象存储同步、数据库复制或备份软件。任何“实时”方案都要监控延迟、失败、磁盘空间和 SSH 连通性。

---

## 6. 故障排查速查

| 现象 | 先查什么 | 常见原因与处理 |
|---|---|---|
| `journalctl` 重启后没有旧日志 | `ls -ld /var/log/journal`、`Storage` 配置 | `/var/log/journal` 不存在或 `Storage=volatile/auto`；按 2.2 建目录并设 `Storage=persistent` |
| `journalctl` 显示磁盘占用很大 | `journalctl --disk-usage`、`/etc/systemd/journald.conf.d/` | 未设 `SystemMaxUse` 或业务日志暴涨；设配额并用 `--vacuum-size`，再排查日志源 |
| `tail /var/log/messages` 没新日志 | `journalctl -n 20`、`systemctl status rsyslog`、`rsyslogd -N1` | 查错了发行版文件（Ubuntu 通常是 syslog）；rsyslog 配置错误或服务未运行；先修配置再重启 |
| 改 rsyslog 配置后服务起不来 | `rsyslogd -N1`、`journalctl -u rsyslog -n 50` | drop-in 语法错误、include 顺序、文件不存在；恢复上一个备份或移除新 drop-in，检查后重启 |
| 中心服务器收不到日志 | 客户端能否连 514：`nc -vz 192.168.10.55 514`；服务端 `ss -lntp | grep 514`；服务端防火墙；两边 rsyslog 状态 | 服务端未加载 `imtcp`、TCP 514 未监听、防火墙只放行 UDP、客户端规则没加载、网络路由/安全组阻断 |
| 日志只去远端、本地文件没有 | 客户端先匹配到的规则/转发顺序、本地 drop-in | 规则顺序或 `& stop` 提前中止；把本地规则放在转发前并去掉 `stop`，或明确想要只转发 |
| NFS `mount: connection timed out` | 服务端 `systemctl status nfs-server`、`ss -lntp | grep 2049`、防火墙、`rpcinfo -p` | 服务未启动、防火墙未放行 2049/tcp、路由问题、NFSv4 被客户端用了错误版本；先确认端口和版本 |
| `showmount -e` 超时但 v4 能挂 | 服务端/客户端 111、20048、`rpcinfo -p` | NFSv4 挂载不需要 mountd；若只缺 showmount，可忽略；确需使用则只在实验网段放行 rpcbind/mountd，不要暴露给公网 |
| 能挂载但 `Permission denied` | 客户端/服务端 `id nfsuser`、`ls -ldn /srv/nfs/share`、服务端 `exportfs -v`、`journalctl -u nfs-server` | UID/GID 不一致；目录权限不允许；`root_squash` 导致 root 写入变成 nobody（这是预期，用正确用户写）；SELinux AVC（Rocky）需 `restorecon` 或检查审计日志 |
| 重启后挂载没了/应用启动时目录空 | `/etc/fstab`、`findmnt`、`systemctl status remote-fs.target` | fstab 条目缺失或拼写错、挂载晚于应用启动、NFS 服务端不可达；检查 fstab、应用单元依赖，谨慎使用 `nofail` |
| `mount` 时提示 “access denied by server” | 导出的客户端范围、客户端源 IP、`exportfs -v` | 客户端不在导出的网段、导出后未 `exportfs -ra`、反解/来源 IP 与预期不符；导出范围用实际客户端网段并最小化 |
| rsync 第一次成功、之后 `Permission denied (publickey)` | 在本机以 `syncuser` 执行 `ssh -vvv -o BatchMode=yes syncuser@192.168.10.58`；检查 `~/.ssh` 权限、`authorized_keys`、SELinux 对 home 的标签 | 人工使用了别的用户/密钥、私钥权限过宽、目标端 `authorized_keys` 权限、家目录 SELinux 上下文；修正权限/上下文，不要用 `PermitRootLogin yes` 绕过 |
| rsync 漏文件、误删或把不该传的传了 | 先加 `--dry-run --itemize-changes`；核对路径末尾的 `/`、`--exclude` 写法、退出码和日志 | 源路径末尾斜杠语义不同、排除规则只写了 `cache` 但路径不同、`--delete` 目标指错、锁冲突/网络中断导致部分同步；停同步、从独立备份恢复并修正规则 |
| lsyncd/lab-watch-sync 不触发 | `systemctl status`、日志、源目录是否真的是本地文件系统、inotify 是否报 limit/watch 错误 | 以错误的用户运行、SSH 密钥不可读、`inotify` 事件未覆盖（如 chmod 用 `attrib` 已在脚本中覆盖）、NFS 远程写入不产生本地 inotify、事件洪流导致落后；用 cron 对账，并监控最后成功时间 |

---

## 7. 安全与运维最佳实践

1. **日志**
   - 给 journal 和 rsyslog 文件设容量/保留上限并监控磁盘；`/var/log` 单独分区时更容易防止根分区被写满。
   - 保留 SSH/认证日志足够长的时间（按审计要求），但不要无限保存；日志里有敏感信息时限制读权限，必要时在应用层脱敏。
   - 远程 syslog 用独立的管理网/防火墙白名单；互联网场景使用 TLS，并考虑证书校验与访问控制。不要把 514/TCP 暴露到公网。
   - 定期验证日志是否“能收到、能查、能轮转、能清理”；只开服务不验证等于没监控。
2. **NFS**
   - 默认 `root_squash`，只读共享用 `ro`，公共只读用 `all_squash`；不要为了方便使用 `no_root_squash`。
   - 导出限定到具体客户端 IP 或内网网段，防火墙限制 2049 来源；不要把 NFS 暴露到公网。需要强认证/加密时用 NFSv4 + Kerberos 或加密 VPN，不要误以为 `sec=sys` 是安全认证协议。
   - 固定使用 NFSv4.2（`vers=4.2`），尽量不启用 NFSv3 的动态端口；`showmount` 所需的 111/20048 仅对可信内网开放。
   - 让应用以专用 UID/GID 运行并读写共享；避免多个客户端以 root 写共享。用 `sync` 导出并在变更前备份。
   - 监控 NFS 挂载状态和 I/O；服务端单点问题通过外部方案解决，不要用 lsyncd 冒充 NFS 高可用。
3. **同步**
   - 用专用低权限 `syncuser`、专用 SSH 密钥，限制密钥可执行的命令和来源；禁止共享 root 密钥。
   - `--delete` 只在源和目标都明确、且已有独立备份时使用；首次先 `--dry-run`，生产变更先在非峰值演练。
   - 监控同步延迟、最后成功时间、退出码、目标容量；定期做恢复演练；保留离线/不可变备份，防止源端损坏被同步放大。
   - 把 lsyncd、inotify 脚本当作“有限制的镜像工具”：仅针对慢变化、本地文件系统的目录；数据库、VM、大文件持续写入采用相应的一致性复制/备份方案。

---

## 8. 自测题与过关清单

**自测题（先自己回答，再对照正文）：**

1. `/var/log/journal` 不存在时，journald 默认的数据存放在哪里？重启后会怎样？
2. `journalctl -b -1 -p err` 和 `journalctl -u nfs-server --since` 分别想查什么？
3. `local0.err` 与 `local0.=err` 的匹配范围有什么不同？
4. 远程 syslog 使用 TCP 514 时，服务端和客户端各需要哪些配置？为什么不能直接暴露在公网？
5. 在 `rsyslog` 中轮转 `/var/log/lab-app.log` 后，为什么需要通知 rsyslog（postrotate）？
6. NFSv4.2 正常挂载只需要哪个 TCP 端口？`showmount` 为什么还会用到 111/20048？
7. 客户端 root 往 NFS 共享写文件时收到 `Permission denied`，但普通用户能写，最可能是什么原因？应该改 `no_root_squash` 吗？
8. `rsync /srv/app-data` 与 `rsync /srv/app-data/` 作为源路径时有何不同？`--delete` 会做什么？
9. 为什么 `lsyncd`/inotify 同步不能替代数据库备份？为什么它也不能算高可用？
10. Rocky Linux 10 为何不直接 `dnf install lsyncd`？本教程给出的替代路线是什么？

**过关清单（在实验环境逐项打勾）：**

- [ ] 我已把 journald 设置为持久化，并验证重启后 `journalctl --list-boots` 能列出旧启动。
- [ ] 我能用 `journalctl` 按服务、时间、优先级、启动次数和关键字查询日志，并知道如何用 `--vacuum-size`/`--vacuum-time` 清理。
- [ ] 我能在 rsyslog 中新增一个 drop-in，使 local0 日志写入独立文件，并通过 `rsyslogd -N1` 检查。
- [ ] 我已让 `client01` 的日志通过 TCP 514 到达 `log01` 的固定文件，且防火墙只允许实验网段访问。
- [ ] 我已配置 logrotate，并用 `logrotate -d` 和 `-f` 验证了轮转与 HUP。
- [ ] 我已在 Rocky 或 Ubuntu 搭好 NFSv4.2 共享，验证 `exportfs -v`、`showmount -e`、`mount`、读写和 `root_squash`。
- [ ] 我已把 NFS 挂载写入 fstab，知道 `_netdev`、`nofail` 和 `x-systemd.automount` 的取舍。
- [ ] 我已用 `rsync` 从 `web01` 成功同步到 `backup01`，排除了 `cache/` 与 `*.tmp`，并知道 `--delete` 的影响。
- [ ] 我已设置 cron 或 `inotifywait`（或 Ubuntu 的 lsyncd）验证秒级/分钟级同步，并观察到事件日志。
- [ ] 我做过一次恢复演练，并已理解“同步镜像 ≠ 备份 ≠ 高可用”。

---

## 9. 实验清理与回滚

实验完成后，按先停触发、再卸载/删除配置、最后清理防火墙的顺序回滚。**不要在上线环境照抄清理数据目录的命令。**

```bash
# ---- 同步端（web01 / backup01） ----
# 先停自动触发，防止恢复/清理时继续同步
sudo systemctl disable --now lsyncd 2>/dev/null || true
sudo systemctl disable --now lab-watch-sync 2>/dev/null || true
sudo rm -f /etc/systemd/system/lab-watch-sync.service
sudo systemctl daemon-reload
sudo rm -f /etc/cron.d/lab-rsync /usr/local/sbin/lab-rsync.sh /usr/local/sbin/lab-watch-sync.sh
# 如曾用 systemctl edit lsyncd 覆盖：可执行 sudo systemctl revert lsyncd 恢复单元默认值
# 删除数据前确认路径；实验目录：
# sudo rm -rf /srv/app-data /srv/backup/app-data
# sudo userdel -r syncuser   # 如实验账号不再需要；先确认没有别的用途

# ---- NFS 客户端 client01 ----
sudo umount /mnt/nfs-share 2>/dev/null || true
sudo umount /mnt/nfsauto/share 2>/dev/null || true
# 手动编辑删除 /etc/fstab 里包含 /mnt/nfs-share 的实验行（先备份）
# 删除 /etc/auto.master.d/nfs.autofs 和 /etc/auto.nfs（如做过 autofs）
# sudo systemctl disable --now autofs 2>/dev/null || true

# ---- NFS 服务端 nfs01 ----
# 先让客户端卸载，再撤销导出
# 用编辑器删除 /etc/exports 中本实验的两行，然后：
sudo exportfs -ra
sudo systemctl disable --now nfs-server 2>/dev/null || true
# 移除防火墙中本实验的 rich rule/ufw 规则（按你自己的规则编号）
# sudo firewall-cmd --permanent --remove-rich-rule='rule family="ipv4" source address="192.168.10.0/24" service name="nfs" accept'
# sudo firewall-cmd --reload
# sudo ufw status numbered  然后 ufw delete <编号>

# ---- 日志服务器/客户端 ----
sudo systemctl disable --now rsyslog 2>/dev/null || true   # 仅实验机可停；生产机通常保留并仅删除实验 drop-in
# 如要保留 rsyslog：只删除以下实验文件，再检查配置并重启
# sudo rm -f /etc/rsyslog.d/60-lab-local.conf /etc/rsyslog.d/90-lab-remote.conf /etc/rsyslog.d/90-lab-forward.conf /etc/logrotate.d/lab-logs
# sudo /usr/sbin/rsyslogd -N1 && sudo systemctl restart rsyslog
# 移除为实验添加的防火墙 514 规则
# 删除 /etc/systemd/journald.conf.d/60-lab.conf 后重启 systemd-journald 可恢复原策略
```

**别忘了移除实验防火墙规则**：实验时为了方便放行 514、111、20048 的规则，如果只删服务配置不删防火墙规则，端口可能仍对外暴露，尤其是云安全组和外层防火墙也要检查。清理完用 `ss -lntup`、`firewall-cmd --list-all` 或 `ufw status numbered` 复核。

---

## 10. 官方参考

- systemd `journalctl` 与 `journald.conf` 手册：`man journalctl`、`man journald.conf`（系统自带）。
- rsyslog 官方文档：<https://www.rsyslog.com/doc/>；`imtcp`、`omfwd`、`omfile` 参数以 `man rsyslog.conf` 和官方文档为准。
- `exports(5)`、`nfs(5)`、`exportfs(8)`、`mount.nfs(8)`、`autofs(5)`（各发行版安装后可通过 `man` 查看）。
- lsyncd 官方站点与 `default.rsyncssh` 配置说明：<https://lsyncd.github.io/lsyncd/>、<https://lsyncd.github.io/lsyncd/manual/config/layer4/>。
- Rocky Linux 10 文档：Mirroring Solution - lsyncd（说明 Rocky 10 的 EPEL 不含该包）：<https://docs.rockylinux.org/10/guides/backup/mirroring_lsyncd/>。
- Ubuntu 24.04 软件包与 `rsyslog`、`nfs-kernel-server`、`lsyncd` 的 man 手册（以本机 `apt-cache policy` 和实际版本为准）。
