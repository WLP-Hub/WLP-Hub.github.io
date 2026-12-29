---
title: "01-Docker架构、Namespace-Cgroup与容器生命周期"
description: "从「容器不是小虚拟机」切入，拆解一次 docker run 背后的架构与 Namespace/Cgroup v2 隔离机制，并在 Ubuntu 24.04 与 Rocky Linux 10 上完成 Docker Engine 安装、镜像分层与容器生命周期实验。"
pubDate: 2026-12-25
tags: ["Docker", "容器", "Namespace", "Cgroup", "Linux"]
---
# 01｜Docker 架构、Namespace-Cgroup 与容器生命周期

> 这是“07-Docker 容器技术”的第一篇。读完本篇，你应当能独立回答三个问题：容器和虚拟机到底差在哪；一个 `docker run` 背后有哪几个进程在干活；容器为什么“看起来像一台机器”，但实际上没有自己的内核。

## 本篇能学到什么

- 用自己的话讲清容器与虚拟机的隔离边界、性能特征和适用场景。
- 画出并解释 Docker Engine 的 Client / Server 架构，以及 dockerd、containerd、containerd-shim、runc 各自负责什么。
- 在 Ubuntu 24.04 与 Rocky Linux 10 上用 Docker 官方 `docker-ce` 仓库完成安装，避开与 Podman、runc 等软件包的冲突，并配好用户组与防火墙。
- 说出 Linux 的 pid、mnt、net、uts、ipc、user、cgroup、time 等 Namespace 各隔离什么，理解“容器共享宿主机内核”。
- 用 Cgroup v2 给容器设置 CPU、内存、进程数上限，并知道怎么验证限制真的生效。
- 理解镜像分层、overlay2 联合文件系统、容器可写层，以及镜像和容器的关系。
- 熟练使用 `run/create/start/stop/restart/rm/exec/logs/inspect/stats/ps`，并会配置端口、重启策略、资源限制、日志驱动。
- 按排障表定位“容器起不来、端口不通、被杀、日志太多、磁盘被占满”等常见故障。

## 实验环境与约定

| 角色 | 主机名 | IP | 系统 | 配置 |
| --- | --- | --- | --- | --- |
| Ubuntu 节点 | ubuntu-node | 192.168.10.11 | Ubuntu 24.04 LTS | 2 vCPU / 4 GB 内存 / 40 GB 磁盘 |
| Rocky 节点 | rocky-node | 192.168.10.12 | Rocky Linux 10 | 2 vCPU / 4 GB 内存 / 40 GB 磁盘 |

- 两台机器都是虚拟机，做任何危险操作前先在虚拟化平台“打快照”。本篇的卸载、删除数据目录等操作都会给出回滚建议。
- 登录用户为具有 `sudo` 权限的普通用户 `ops`。示例中命令提示符用 `$` 表示普通用户，需要提权的命令都写了 `sudo`。
- 示例网段为 `192.168.10.0/24`；涉及密码的地方一律用 `CHANGE_ME` 占位，不要原样使用。
- 镜像标签和软件版本以 `docker.io`、`download.docker.com` 当下实际提供的为准。文中 `nginx:1.28-alpine`、`ubuntu:24.04`、`alpine:3.22` 仅作为示例，它们会随时间淘汰；生产环境请固定到具体版本甚至 digest（方法见第 2 篇）。
- 做实验的两台机器都能访问互联网，或者能访问内网镜像仓库。离线环境需要另行同步软件包与镜像，本篇不展开。

## 一、容器不是“小虚拟机”

### 1.1 一句话区别

**虚拟机**把整台“假电脑”虚拟出来：它有自己的一套虚拟 CPU、内存、磁盘和网卡，运行一个完整的客户机操作系统，客户机里跑着自己的内核。**容器**则只是宿主机上被 Namespace 隔离、被 Cgroup 限量的若干普通进程，它们直接调用宿主机的内核，运行所需的文件系统与依赖被打包进镜像。前者是“虚拟硬件 + 独立内核”，后者是“隔离视图 + 资源限额 + 镜像文件系统”。

### 1.2 对比表

| 维度 | 虚拟机 | 容器 |
| --- | --- | --- |
| 隔离对象 | 整台硬件，含独立内核 | 进程、网络、挂载点、主机名等视图 |
| 内核 | 每个虚拟机一个内核 | 所有容器共享宿主机内核 |
| 启动速度 | 数十秒到分钟 | 通常数百毫秒到数秒 |
| 资源占用 | 每个虚拟机都带一套 OS | 只占应用与依赖 |
| 密度 | 一台宿主机跑十几个 | 一台宿主机可跑几十上百个 |
| 安全边界 | 强，Hypervisor 层隔离 | 较弱，内核逃逸即宿主机失守 |
| 定制需求 | 可换内核、加载模块、跑异构 OS | 不能换内核，只能跑兼容宿主机的 OS 用户态 |
| 典型场景 | 运行数据库、异构系统、强隔离租户 | 微服务、持续交付、弹性伸缩、同语言应用打包 |

两个容易混淆的点：一是容器里 `uname -r` 显示的仍是宿主机内核，想换内核只能用虚拟机或换宿主机；二是默认情况下容器内 UID 0 就是宿主机 UID 0，只是被 Capabilities、seccomp 等削了权，并不是“安全沙箱里的 root”。需要异构内核、强隔离多租户或系统级热迁移时仍然要用虚拟机；常见的生产形态是“虚拟机里跑容器”。

## 二、Docker 架构：一次 `docker run` 发生了什么

### 2.1 组件与职责

Docker Engine 是典型的 Client/Server 架构：

| 组件 | 位置 | 职责 |
| --- | --- | --- |
| `docker` 命令行客户端 | `/usr/bin/docker` | 解析命令，把请求通过 REST API 发给 dockerd；本身不创建容器 |
| `dockerd` | 守护进程 `docker.service` | Docker 的 API 入口与“大脑”：镜像、网络、卷、容器的管理，身份认证、日志、事件 |
| `containerd` | `containerd.service`，systemd 管理 | 业界通用的容器运行时管理器，负责镜像拉取与解包、容器执行与生命周期、快照 |
| `containerd-shim-runc-v2` | 每个运行中的容器一个 | 承上启下的“垫片”：容器主进程退出后它负责收尾、上报状态，并让容器进程不依赖 dockerd 存活 |
| `runc` | 被 containerd 调用，短命进程 | 按 OCI Runtime 规范创建容器：设置 Namespace、Cgroup、rootfs，最后 `execve` 应用进程后退出 |
| `docker-proxy` | 发布端口时可能出现 | 处理本机回环地址的端口转发；跨主机流量主要由 iptables/nftables 规则走 DNAT |

OCI（Open Container Initiative）定义了两个关键规范：**镜像规范**（镜像长什么样，如 manifest、config、layer 的 tar.gz）和**运行时规范**（如何根据一个 bundle 启动容器）。因为大家都遵守 OCI，所以 `docker` 构建的镜像可以交给 containerd、Podman、Kubernetes（通过 CRI）运行。

### 2.2 调用链与典型进程树

```
docker CLI ──HTTP/Unix socket──► dockerd (API :2375? 默认仅 unix socket)
                                    │ gRPC
                                    ▼
                                containerd
                                    │ 创建任务
                                    ▼
                         containerd-shim-runc-v2 ──► runc ──► 应用进程 (PID 1)
                                 (每个容器一个)       (设置完 ns/cgroup 后退出)
```

登录宿主机后用下面的命令对照观察（装好 Docker 之后执行）：

```bash
# 宿主机上的关键进程
ps -ef | grep -E 'dockerd|containerd' | grep -v grep

# 运行一个容器后再看：容器里有 nginx 进程，宿主机上也有对应的 shim 和 nginx
docker run -d --name arch-demo nginx:1.28-alpine
ps -ef | grep -E 'shim|nginx' | grep -v grep
```

预期能看到：

- `dockerd` 和 `containerd` 始终在运行，是 systemd 服务。
- 多出一个 `containerd-shim-runc-v2 -namespace moby -id <完整容器ID> ...` 进程。
- `nginx: master process nginx -g daemon off;` 直接运行在宿主机进程表里，它的 PID 不是 1，而容器内部的视图里它是 PID 1。
- `runc` 在启动后已经退出，平时看不到。

这解释了容器改一个关键点：**你以为是“容器里的 1 号进程”，其生命周期由 shim 托管；杀掉 dockerd 重启，运行中的容器不会全部消失**（但重启宿主机会按重启策略重新拉起）。同时 `docker stop` 发信号的直接对象也是这个宿主机进程。

### 2.3 Client 与 Server 如何通信

- Linux 默认监听 `unix:///var/run/docker.sock`（属主 `root:docker`、权限 `660`），这就是“加入 docker 组即可用 docker”、也是“docker 组等同 root”的原因。也可用 `DOCKER_HOST=ssh://ops@192.168.10.11 docker ps` 经 SSH 访问远端守护进程。
- **绝不要**把 `dockerd` 暴露在 `0.0.0.0:2375` 明文监听；TCP 只应在开启 TLS 双向认证的受控场景使用。`docker` 来自 `docker-ce-cli` 包，`docker compose` 与 `docker buildx` 是来自 `docker-compose-plugin`、`docker-buildx-plugin` 的插件。

### 2.4 Docker 的网络、存储与日志在哪里

| 对象 | 默认位置/机制 | 说明 |
| --- | --- | --- |
| 数据根目录 | `/var/lib/docker`（两发行版相同） | 镜像层、容器可写层、卷、日志、网络元数据 |
| 守护进程配置 | `/etc/docker/daemon.json` | 默认可能不存在，需要手工创建 |
| 默认网桥 | `docker0`，网段通常 `172.17.0.0/16` | 与实验网段 `192.168.10.0/24` 不冲突，下一篇详解 |
| 容器标准输出日志 | `/var/lib/docker/containers/<容器ID>/<容器ID>-json.log` | 由日志驱动决定，默认 `json-file` 无上限 |
| 宿主机日志 | `journalctl -u docker` / `journalctl -u containerd` | 守护进程自身的日志，查启动失败先看这里 |
| 客户端凭据 | `~/.docker/config.json` | `docker login` 后保存仓库认证信息 |

## 三、安装 Docker Engine（Ubuntu 24.04 与 Rocky Linux 10）

Docker 公司维护的 `docker-ce`（Community Edition）仓库是官方安装方式。两发行版都以 Docker 官方文档为准，安装的组件一致：`docker-ce`、`docker-ce-cli`、`containerd.io`、`docker-buildx-plugin`、`docker-compose-plugin`。发行版自带的 `docker.io`、`podman`、`runc` 等包与 Docker 官方包存在冲突，不能混着装。

### 3.1 安装前检查（两台都做）

```bash
# 确认发行版
cat /etc/os-release | head -n 4
uname -r
systemctl is-active firewalld 2>/dev/null || true   # Rocky 常见
ufw status 2>/dev/null | head -n 3 || true          # Ubuntu 常见
# 确认已有容器相关软件包（输出为空说明没有冲突）
dpkg -l 2>/dev/null | grep -E 'docker|containerd|podman|runc' || true   # Ubuntu
rpm -qa 2>/dev/null | grep -E 'docker|containerd|podman|runc' || true   # Rocky
# 确认内核是 Cgroup v2（Ubuntu 24.04 与 Rocky 10 默认都是）
stat -fc %T /sys/fs/cgroup        # 期望输出 cgroup2fs
```

如发现曾装过 `docker.io`、`podman-docker` 等，先决定去留。实验室可以直接移除，但**生产机上先确认没有业务容器依赖它**，并做好快照。

### 3.2 Ubuntu 24.04 LTS 安装步骤

```bash
# 0) 如存在旧的冲突包，先卸载（有业务请先评估）
sudo apt remove -y docker.io docker-compose docker-compose-v2 docker-doc docker-buildx podman-docker containerd runc

# 1) 安装基础依赖
sudo apt update
sudo apt install -y ca-certificates curl

# 2) 导入 Docker 官方 GPG 公钥（放到独立钥匙环目录）
sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
sudo chmod a+r /etc/apt/keyrings/docker.asc

# 3) 用 deb822 格式写官方仓库（较新版本的 Docker 官方推荐写法）
sudo tee /etc/apt/sources.list.d/docker.sources > /dev/null <<EOF
Types: deb
URIs: https://download.docker.com/linux/ubuntu
Suites: $(. /etc/os-release && echo "${UBUNTU_CODENAME:-$VERSION_CODENAME}")
Components: stable
Architectures: $(dpkg --print-architecture)
Signed-By: /etc/apt/keyrings/docker.asc
EOF

# 4) 安装 Docker Engine 及插件
sudo apt update
sudo apt install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin

# 5) 确认包确实来自 download.docker.com 而不是 Ubuntu 的 docker.io
apt-cache policy docker-ce
```

逐条说明：

- 第 0 步里的 `containerd`、`runc` 是 Ubuntu 仓库的旧依赖包，若存在会与 `containerd.io` 冲突。`podman-docker` 会提供同名 `docker` 命令，不清掉会混淆。
- 第 3 步中 `$(...)` 会被 shell 展开为 `noble` 等系统代号。`Architectures` 按 `amd64/arm64` 自动填充。也可以从旧教程学到的 `/etc/apt/sources.list.d/docker.list` 单行写法，但新系统请优先用官方当前的 deb822 写法。
- `apt-cache policy docker-ce` 的 `500` 来源应是 `https://download.docker.com/linux/ubuntu noble/stable amd64 Packages`。如果是 `packages.ubuntu.com`，说明装成了 `docker.io`。

Ubuntu 安装后 `docker.service` 默认已启动且开机自启，验证：

```bash
systemctl is-active docker
sudo docker version
```

### 3.3 Rocky Linux 10 安装步骤

```bash
# 0) 移除冲突包（包括 Podman 与 runc 包，先确认没有业务在用）
sudo dnf remove -y docker docker-client docker-client-latest docker-common \
  docker-latest docker-latest-logrotate docker-logrotate docker-engine podman runc

# 1) 安装仓库管理插件并添加官方仓库
sudo dnf -y install dnf-plugins-core
sudo dnf config-manager --add-repo https://download.docker.com/linux/rocky/docker-ce.repo

# 2) 安装 Docker Engine 及插件（如提示依赖冲突，先读报错再决定是否加 --allowerasing）
sudo dnf install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin

# 3) 启动并设为开机自启
sudo systemctl enable --now docker
sudo systemctl status docker --no-pager
```

逐条说明：

- Rocky 安装介质可能自带 `podman`、`runc` 或 `podman-docker`（提供 `docker` 兼容命令）。`docker-ce` 依赖 `containerd.io`，而 `containerd.io` 与 `runc` 包冲突，`podman-docker` 又占用 `docker` 命令名，所以必须先处理。**移除 `runc` 可能影响本机 Podman**，如果这台机器上还有 Podman 容器，先迁移或换一台机器。
- 若 `dnf install` 提示 `--allowerasing` 才能继续，说明仍有冲突包；确认命令输出中的冲突包名后再执行 `sudo dnf install --allowerasing ...`，不要盲目加参数。
- 校验 Docker 仓库公钥指纹应为 `060A 61C5 1B55 8A7F 742B 77AA C52F EB6B 621E 9F35`（官方文档给出）。可执行 `rpm -q gpg-pubkey --qf '%{NAME}-%{VERSION}-%{RELEASE} %{SUMMARY}\n' | grep -i docker` 查看导入的包及其说明。
- **Rocky 上 `dnf install` 不会自动启动 Docker，也不会把用户加入 docker 组**，必须显式 `systemctl enable --now docker`。
- `dnf` 里可用的版本用 `dnf list docker-ce --showduplicates | sort -r` 查看；版本后缀按 Rocky 版本不同（例如 `.el10` 与 `.el9`），以实际输出为准，不要照抄别处的 `.el9` 包名到 Rocky 10 上。

RHEL 系还应确认 SELinux 状态：

```bash
getenforce        # Enforcing 是正常状态，不要为了跑 Docker 关掉它
```

Docker 官方包会安装并依赖 `container-selinux` 策略。如果安装过程提示缺少 `container-selinux`，优先确认官方仓库配置正确、系统已注册更新，再按官方文档启用所需仓库，而不是 `setenforce 0`。

### 3.4 安装后配置：用户组、服务与防火墙

**（1）把运维用户加入 docker 组**

```bash
# Ubuntu 上该组通常已由安装包创建；Rocky 如没有则先 sudo groupadd docker
sudo usermod -aG docker $USER
```

使新组生效有两种方式：注销并用该用户重新登录（推荐），或者 `newgrp docker` 在当前 shell 临时切换。验证：

```bash
id | grep -o 'docker'      # 输出 docker 表示已生效
docker run --rm hello-world
```

> 安全警告：能访问 `/var/run/docker.sock` 的用户可以通过挂载宿主机根目录等方式获得 root 权限，因此 **docker 组等价于 root**。不要把不可信账号加入该组。更安全的替代是 rootless 模式（`dockerd-rootless-setuptool.sh install`，见官方文档）或通过受控的 API/CI 平台执行 docker 命令。

如果之前用 `sudo docker` 运行过命令导致 `~/.docker` 权限异常（报 `permission denied`，提示 `mkdir /home/ops/.docker`），执行：

```bash
sudo chown "$USER":"$USER" ~/.docker -R
sudo chmod g+rwx "$HOME/.docker" -R
```

**（2）服务状态与日志**

```bash
systemctl is-enabled docker containerd
systemctl status docker --no-pager -l
journalctl -u docker -n 50 --no-pager
```

- 修改 `/etc/docker/daemon.json` 后重载：`sudo systemctl daemon-reload` 并非必需，但**必须** `sudo systemctl restart docker` 才能让配置生效。
- 重启 Docker 守护进程会重启所有运行中的容器（除非使用 live-restore），生产环境应安排在维护窗口。

**（3）防火墙**

Rocky 默认启用 `firewalld`，Ubuntu 的 `ufw` 默认不启用（`ufw status` 显示 `inactive`）。实验需要在局域网访问 `192.168.10.11:8080` 时：

```bash
# Rocky：放行 HTTP 与 8080/tcp
sudo firewall-cmd --permanent --add-service=http
sudo firewall-cmd --permanent --add-port=8080/tcp
sudo firewall-cmd --reload
sudo firewall-cmd --list-all

# Ubuntu（仅当 ufw 已启用时）
sudo ufw allow 8080/tcp
sudo ufw status
```

> **Docker 与防火墙的坑**：Docker 官方文档明确警告，容器发布的端口会绕过 `ufw`/`firewalld` 的常规 INPUT 规则（利用 iptables/nftables 的 DNAT 转发路径），所以“主机防火墙没放行 8080，但容器端口还是能通”是正常现象，不是防火墙坏了。不要把安全寄托在“没开端口就没人扫到”上。可靠做法：发布端口时写 `-p 127.0.0.1:8080:80` 只让本机访问，或用 `DOCKER-USER` 链限制来源，再配合云安全组。Docker 只兼容 `iptables-nft`/`iptables-legacy`，若系统已改用原生 `nft` 规则会有兼容问题，改规则前先在测试机验证。

> 默认 `json-file` 日志驱动不限制日志大小，长期运行会占满 `/var/lib/docker`。安装完成后请立刻按 7.6 节在 `/etc/docker/daemon.json` 配置日志轮转；日志驱动在容器创建时确定，改配置只对新建容器生效。

### 3.5 hello-world 验证与两发行版差异

```bash
docker run --rm hello-world
```

看到 `Hello from Docker!` 与“This message shows that your installation appears to be working correctly.”说明客户端、守护进程、镜像拉取、runc 启动链路全部打通。如果拉取超时，见排障表里的镜像源问题。

| 项目 | Ubuntu 24.04 | Rocky Linux 10 |
| --- | --- | --- |
| 仓库配置 | `/etc/apt/sources.list.d/docker.sources`（deb822） | `/etc/yum.repos.d/docker-ce.repo`（dnf） |
| 公钥位置 | `/etc/apt/keyrings/docker.asc` | rpm 数据库中的 `gpg-pubkey` |
| 安装命令 | `apt install docker-ce ...` | `dnf install docker-ce ...` |
| 旧包冲突 | `docker.io`、`containerd`、`runc`、`podman-docker` | `podman`、`runc`、`podman-docker` 及旧 docker-* |
| 安装后服务状态 | 自动启动并 enable | 不自动启动，需 `systemctl enable --now docker` |
| 服务名 | `docker.service`、`containerd.service` | 同左 |
| 配置文件/数据目录 | `/etc/docker/daemon.json`、`/var/lib/docker` | 同左 |
| 防火墙 | `ufw`（默认未启用） | `firewalld`（默认启用） |
| SELinux | AppArmor（Docker 默认配置） | SELinux Enforcing，挂载卷需注意 `:Z`（见第 3 篇） |

## 四、Namespace：容器“看起来独立”的真相

### 4.1 一张表看懂各类 Namespace

| Namespace | 隔离的内容 | 不隔离/说明 |
| --- | --- | --- |
| `pid` | 进程号视图：容器内应用是 PID 1，看不到宿主机其他进程 | 宿主机仍能看到真实 PID；`--pid=host` 会让容器看到宿主机进程表，慎用 |
| `mnt`（mount） | 挂载点视图与根文件系统 | 容器默认得到镜像文件系统作为 `/`，挂载卷可让部分目录与宿主机共享 |
| `net` | 网卡、IP、端口、路由、iptables、`/proc/net` | 默认每个容器独立 netns 与 veth 网卡；`--network=host` 共享宿主机网络栈 |
| `uts` | 主机名与域名（`hostname`/`domainname`） | `--hostname` 只改视图，不改宿主机 |
| `ipc` | System V IPC、POSIX 消息队列 | 共享内存通信；`--ipc=host` 一般不推荐 |
| `user` | UID/GID 映射：容器内 UID 映射为宿主机不同 UID | Docker 默认**未开启**；需 `--userns-remap` 或 rootless 才启用 |
| `cgroup` | cgroup 目录视图 | 与 Cgroup 限制是两回事：namespace 管“看得到哪些 cgroup”，cgroup 管“能用多少资源” |
| `time` | 开机时间与单调时钟（`CLOCK_BOOTTIME`、`CLOCK_MONOTONIC`） | Linux 5.6+；`/proc/uptime` 也可因挂载不同而表现不同 |
| `pid_for_children`、`time_for_children` | 分别为子进程使用的 pid、time namespace | 创建子进程时生效，属于实现细节 |

一句话：Namespace 负责“**你看到的世界**”，Cgroup 负责“**你能用多少**”，Capabilities/seccomp/AppArmor/SELinux 负责“**你能做什么**”。

### 4.2 动手验证隔离

先看宿主机的命名空间与内核：

```bash
uname -r
ls -l /proc/self/ns/
```

再在容器里看同样的东西：

```bash
docker run --rm alpine:3.22 sh -c 'uname -r; ls -l /proc/self/ns/; ps -ef'
```

观察结论：

- 容器里的 `uname -r` 与宿主机完全一致——共用内核。若客户机是 Alpine、宿主是 Ubuntu，Alpine 只是提供了自己的用户态和包管理，内核仍是 Ubuntu 的。
- 两边 `/proc/self/ns/*` 的 inode 编号都不同，说明分别处在不同的 Namespace 实例中。
- `ps -ef` 在 Alpine 里可能报错或看不到进程，因为精简镜像没带 `procps`；可改用 `cat /proc/1/cmdline | tr '\0' ' '` 查看 1 号进程。
- 容器内 `$$` 与 `ps` 看到的 PID 1 都只是容器 pid namespace 内的视图。

或者直接观察 PID 1 的身份：`docker run -d --name pid-demo alpine:3.22 sleep 600`，然后对比 `docker exec pid-demo sh -c 'echo $$; cat /proc/1/comm'` 与宿主机 `docker inspect -f '{{.State.Pid}}' pid-demo`。容器内是 `1`，宿主机上是几百、上千的真实 PID。

### 4.3 默认的 root 并不是“安全沙箱里的 root”

- 默认容器进程以 UID 0 启动，对应宿主机 UID 0；是否拥有全部内核权限由 Capabilities（默认约 14 项）、seccomp、AppArmor/SELinux 共同限制，不是真正的“全能 root”，但权限仍远大于普通用户。
- 挂载 `/var/run/docker.sock` 或 `/` 进容器，等于把宿主机控制权交给该容器。
- 实践：镜像里创建普通用户并用 `USER` 指定（第 2 篇详述）；运行时不加 `--privileged`；按需 `--cap-drop ALL --cap-add <所需能力>`；加 `--security-opt no-new-privileges:true`；敏感挂载用只读 `:ro`；多租户场景开启 user namespace remap。

## 五、Cgroup v2：给容器戴上“紧箍咒”

### 5.1 先确认宿主机用的是 v2

```bash
stat -fc %T /sys/fs/cgroup        # cgroup2fs 表示 v2 统一层级
mount | grep cgroup | head
```

Ubuntu 24.04 与 Rocky Linux 10 默认启用 Cgroup v2。与 v1 相比，v2 只有一个统一层级，CPU、内存、IO、pids 等控制器挂在同一个目录树下，接口文件如 `cpu.max`、`memory.max`、`pids.max`。可用 `cat /sys/fs/cgroup/cgroup.controllers` 查看宿主机启用的控制器（常见含 `cpu cpuset memory pids` 等，具体取决于内核配置）。

### 5.2 Docker 的资源限制参数

| 参数 | 作用 | Cgroup v2 下的落点（systemd 驱动） |
| --- | --- | --- |
| `--cpus=0.5` | CPU 配额，相当于 0.5 个核；内部换算为 `NanoCpus` | `cpu.max` = `50000 100000` |
| `--cpu-shares=512` | 相对权重，仅在争抢时生效，不是硬上限 | `cpu.weight`（按换算生成） |
| `--memory=128m` | 内存硬上限；超过后被 OOM kill | `memory.max` |
| `--memory-swap` | 内存+swap 总上限；等于 `--memory` 表示禁用 swap | `memory.swap.max` |
| `--pids-limit=100` | 容器内进程/线程数上限 | `pids.max` |

说明：`--memory` 的最小可用值有限制（历史要求不低于 6 MB），实际应结合应用压测设置。未设置任何限制时容器可以使用宿主机全部资源，这是生产事故的常见来源，必须显式限制。

### 5.3 实验：启动一个被限量的容器并验证

```bash
# 启动一个限制为 0.5 核、128 MiB 内存、100 个进程的 nginx
docker run -d --name limit-demo --cpus=0.5 --memory=128m --pids-limit=100 nginx:1.28-alpine

# 查看 Docker 记录的配置
docker inspect -f 'NanoCpus={{.HostConfig.NanoCpus}} Memory={{.HostConfig.Memory}} PidsLimit={{.HostConfig.PidsLimit}}' limit-demo
# 期望: NanoCpus=500000000 Memory=134217728 PidsLimit=100
```

再直接读 Cgroup 文件（Docker 使用 systemd cgroup 驱动时，每个容器有一个 scope）：

```bash
CID=$(docker inspect -f '{{.Id}}' limit-demo)
CGPATH=/sys/fs/cgroup/system.slice/docker-$CID.scope
cat $CGPATH/cpu.max        # 期望形如 50000 100000
cat $CGPATH/memory.max     # 期望 134217728
cat $CGPATH/pids.max       # 期望 100
```

如果 `docker info | grep 'Cgroup Driver'` 显示 `cgroupfs` 而不是 `systemd`，路径会不同；较新版本的 Docker 在 Cgroup v2 主机上默认使用 systemd 驱动。找不到目录时先确认驱动类型，不要盲目在 `/sys/fs/cgroup` 下硬猜。

实时观察资源使用：

```bash
docker stats --no-stream limit-demo
```

输出列包括 `CPU %`、`MEM USAGE / LIMIT`、`MEM %`、`NET I/O`、`BLOCK I/O`、`PIDS`。`MEM USAGE / LIMIT` 应显示类似 `x MiB / 128 MiB`。可以把 `docker stats` 理解为 `top` 的容器版。

### 5.4 触碰上限时会发生什么

- **CPU 超限**：不会报错，只是被 throttle（节流），表现为变慢。可用 `docker stats` 观察 `CPU %` 不会长期高于 `--cpus` 对应的值（`0.5` 即 50%，多核比例换算）。
- **内存超限**：内核 OOM killer 杀掉容器内进程，常见退出码 `137`。用 `docker inspect -f 'OOMKilled={{.State.OOMKilled}} ExitCode={{.State.ExitCode}}' <容器>` 查证，`OOMKilled=true` 基本可断定触碰了内存限制；137 也可能是 `docker kill` 或 `stop` 超时，要结合 `State.Error` 判断。
- **进程数超限**：新进程 `fork` 失败，常见报错 `Resource temporarily unavailable`（`fork: retry: Resource temporarily unavailable`），此时 `pids.max` 生效。Java 这类线程多的应用要按线程数设置 `--pids-limit`，不能只按进程数。
- **动态调整**：`docker update --memory 256m --cpu-shares 512 limit-demo` 可以改部分限制，但不是所有参数都支持热更新（例如 `--cpuset-cpus` 在旧版本可能需重建）。改完用 `docker inspect` 验证。

## 六、镜像、镜像层与联合文件系统

### 6.1 镜像到底是什么

镜像由三部分组成：

1. **Manifest**：描述这个镜像适用于什么架构/OS，以及它由哪些 layer 的 digest 组成。
2. **Config**：JSON 格式的运行配置与历史，如默认 `Cmd`、`Env`、`WorkingDir`、`ExposedPorts`、`User`。
3. **Layers**：一组只读的 tar+gzip（或 zstd）层，每层是相对上一层的文件变化（新增、修改、删除）。

镜像名格式：`[registry/][namespace/]repository[:tag][@digest]`。例如 `docker.io/library/nginx:1.28-alpine` 中 `docker.io` 是默认仓库，`library` 是官方命名空间，`nginx` 是仓库名，`1.28-alpine` 是标签。`nginx` 等价于 `docker.io/library/nginx:latest`。**标签只是可移动的指针，digest（`sha256:...`）才是不可变的内容标识**。

### 6.2 分层与写时复制

- 每条 `Dockerfile` 指令（`FROM`、`RUN`、`COPY`、`ADD` 等）通常形成一层。
- 启动容器时，Docker 在只读镜像层之上加一个**可写层（container layer）**。多个容器可以共用同一份只读镜像层，各自的可写层独立。
- 文件第一次被写时，overlay2 触发**写时复制（Copy-on-Write）**：从下层拷贝到可写层再修改。所以修改大文件有 IO 成本；删除下层文件只是在本层写一个 whiteout 标记，镜像层本身不变。
- **可写层随容器删除而消失**，数据持久化要用 volume 或 bind mount（第 3 篇详述）。
- Docker 默认的存储驱动是 `overlay2`（`docker info | grep 'Storage Driver'`）。它把多层目录联合成单一视图；它不是“把整层拷贝一遍”的笨办法。

验证命令：

```bash
docker info --format '{{.Driver}}'                         # overlay2
docker image history nginx:1.28-alpine | head -n 12        # 每层指令、大小
docker run -d --name layer-demo nginx:1.28-alpine
docker diff layer-demo | head -n 20        # 看容器可写层相对镜像改了什么
echo "hello" > /tmp/hello.txt
docker cp /tmp/hello.txt layer-demo:/tmp/  # 复制文件到可写层
docker diff layer-demo | grep hello        # A /tmp/hello.txt
docker rm -f layer-demo                    # 可写层随容器一起删除
```

`docker diff` 输出前缀：`A` 新增、`C` 修改、`D` 删除。

### 6.3 镜像与容器的关系

- 同一镜像起 10 个容器，不会复制 10 份镜像磁盘占用，只多出各自的可写层。
- `docker commit` 可以把容器可写层保存成新镜像，但**不推荐**把它当作构建方式：不可复现、无构建历史、容易把临时文件和密钥固化进层。可复现的镜像应当来自 Dockerfile（第 2 篇）。

## 七、容器生命周期与常用命令

### 7.1 状态转换

- 主要状态：`created`（已创建未运行）→ `running` → `exited` → `rm` 删除；`restart` 是 stop + start；`pause/unpause` 通过冻结进程实现暂停。
- 容器的“生命周期”就是其 PID 1 进程的生命周期。主进程退出，容器即进入 `exited`，不管里面还有没有别的后台进程（容器不会为了残留子进程继续活着）。
- `docker run` = `docker create` + `docker start`（+ 默认 attach 前台）。`-d` 表示启动后立即返回，后台运行。
- `docker stop` 先发 `SIGTERM`，默认等 10 秒仍未退出再发 `SIGKILL`；`docker kill` 直接 `SIGKILL`，可 `--signal` 指定信号。
- `docker rm` 只能删已停止的容器；删运行中的要 `-f`（等价于先 kill 再删）。`docker rm -v` 会顺带删除与该容器关联的匿名卷，**生产上谨慎**。
- 容器删除后，可写层、容器日志以及匿名卷之外的数据都不可恢复；有数据请确保在卷里并有备份（第 3 篇）。

### 7.2 命令速查表

| 命令 | 作用 | 常用选项 |
| --- | --- | --- |
| `docker ps` | 列出运行中的容器 | `-a` 含已停止；`-q` 只输出 ID；`--filter name=web`；`--format` |
| `docker create [选项] 镜像 [命令]` | 只创建不运行 | 选项与 `run` 基本一致 |
| `docker start/stop/restart 容器` | 启动/停止/重启 | `stop -t 30` 自定义等待 |
| `docker rm 容器` | 删除已停止容器 | `-f` 强制；`-v` 同时删匿名卷 |
| `docker exec [选项] 容器 命令` | 在运行中的容器里再开一个进程 | `-it` 交互；`-u` 指定用户；`--env` |
| `docker logs [选项] 容器` | 查看主进程 stdout/stderr | `-f` 跟随；`--tail 50`；`--since 10m` |
| `docker inspect 容器/镜像` | 查看完整 JSON 元数据 | `-f '{{.State.Status}}'` 模板；`--type` |
| `docker stats` | 实时资源使用 | `--no-stream` 只采样一次；`--format` |
| `docker port 容器` | 查看端口映射 | `80/tcp -> 0.0.0.0:8080` |

### 7.3 退出码的含义

| 退出码 | 常见原因 |
| --- | --- |
| `0` | 主命令执行成功 |
| `1` | 应用自身报错，或 `CMD` 中的 shell 最后一条命令失败 |
| `125` | Docker 守护进程执行 `docker run` 本身出错（如参数非法） |
| `126` | 命令存在但不可执行（权限不足） |
| `127` | 命令不存在（如拼错可执行文件名、镜像里没有该 shell） |
| `137` | 被 SIGKILL 杀死：`docker kill`、`stop` 超时、OOM |
| `143` | 收到 SIGTERM 退出（如 `docker stop` 正常终止） |

### 7.4 重启策略

| 策略 | 行为 |
| --- | --- |
| `no` | 默认，不自动重启 |
| `on-failure[:N]` | 非零退出码才重启，`N` 为最大重试次数；0 退出不重启 |
| `always` | 无论退出码都重启；手动 `docker stop` 后重启 dockerd 仍会拉起 |
| `unless-stopped` | 与 `always` 类似，但手动停止后（即使重启 dockerd）不再自动拉起 |

- 重启策略只在 **dockerd 或宿主机重启后** 以及 **容器退出时** 生效，由 Docker 守护进程执行。对崩溃循环的服务要设置上限或配合健康检查，避免无限重启打满日志和 CPU。
- 重启延迟采用指数退避（100ms 起、每次翻倍、上限约 1 分钟），所以短时间内看到 `RestartCount` 增长慢是正常的。
- 修改已存在容器的策略：`docker update --restart=unless-stopped 容器`。
- 生产上通常选 `unless-stopped`，或者交给 systemd/Kubernetes 管理而不设置 Docker 重启策略（避免两层编排冲突）。

### 7.5 端口发布

```bash
docker run -d --name port-demo -p 8080:80 nginx:1.28-alpine
docker port port-demo
docker ps --format 'table {{.Names}}\t{{.Ports}}'
```

- `-p 宿主机端口:容器端口`；`-p 127.0.0.1:8080:80` 只绑定本机回环；`-p 8080:80/udp` 指定协议；不写宿主机端口时 Docker 随机分配一个高位端口（`docker port` 查看）；`-P` 按镜像 `EXPOSE` 的端口随机发布。
- 端口在容器运行时发布；镜像里的 `EXPOSE` 只是声明用途，**不会自动让外部访问**。
- 若容器没有监听容器端口，映射不会通；先 `docker exec 容器 sh -c 'netstat -lntp || ss -lntp'`（镜像需带工具）确认容器内监听地址是否为 `0.0.0.0`/`::`，只监听 `127.0.0.1` 时外部映射不通。

### 7.6 日志驱动

Docker 支持多种日志驱动：`json-file`（默认）、`local`、`journald`、`syslog`、`gelf`、`fluentd`、`awslogs`、`none` 等，具体可用列表以 `docker info --format '{{.Plugins.Logging}}'` 为准。它们之间的关系：

- **stdout/stderr**（应用打印到控制台或日志文件）由日志驱动接收。`json-file`、`local` 存本地，`journald` 交给 systemd-journald，`fluentd`/`gelf` 发到远端日志系统。
- **应用写到容器内的文件**不会被 `docker logs` 看到；要么把日志打到 stdout/stderr（12-factor 推荐），要么把日志目录挂载到卷。
- 全局默认在 `/etc/docker/daemon.json`，单容器可用 `docker run --log-driver`、`--log-opt` 覆盖。示例（全局，改用更紧凑、默认轮转的 `local` 驱动）：

```json
{
  "log-driver": "local",
  "log-opts": {
    "max-size": "50m",
    "max-file": "5"
  }
}
```

- 日志驱动决定 `docker logs` 能否查到内容：`json-file`、`journald`、`local` 可用，`none` 直接丢弃，远端驱动去对应后端查看。日志文件很大时不要直接 `rm` 正在使用的文件，应重建容器并加轮转；排查磁盘用 `du -sh /var/lib/docker/* | sort -h`。

## 八、分步实操

### 8.1 实操一：跑一个带完整生产参数的 nginx

目标：用一条命令把端口、重启策略、资源限制、日志轮转、名称全部配好，并验证。

```bash
# 1) 启动
docker run -d \
  --name web \
  --restart unless-stopped \
  --cpus 0.5 --memory 128m --pids-limit 100 \
  --log-driver json-file --log-opt max-size=10m --log-opt max-file=3 \
  -p 8080:80 \
  nginx:1.28-alpine

# 2) 看状态：第一次可能显示 Starting/Up，稍等再看
docker ps --filter name=web
docker port web
```

预期 `PORTS` 一栏类似 `0.0.0.0:8080->80/tcp, [::]:8080->80/tcp`，状态 `Up ...`。验证访问：

```bash
curl -I http://127.0.0.1:8080
# 从局域网其他机器： curl -I http://192.168.10.11:8080  （Rocky 需放行 8080）
```

预期返回 `HTTP/1.1 200 OK` 与 `Server: nginx/...`。看不到的话按下表“排障”排查。

```bash
# 3) 日志
docker logs --tail 5 web
docker logs -f web       # 跟踪，Ctrl+C 退出（不会停容器）

# 4) 在运行中的容器里查看
docker exec web ls /usr/share/nginx/html
docker exec web nginx -v
docker exec -it web sh    # 进入 Alpine 的 sh，exit 退出

# 5) 元数据与资源
docker inspect web --format '{{.State.Status}} restarts={{.RestartCount}} oom={{.State.OOMKilled}} cpus={{.HostConfig.NanoCpus}} mem={{.HostConfig.Memory}}'
docker stats --no-stream web
docker top web
```

做一次优雅停止与启动：

```bash
docker stop web                 # 发 SIGTERM，通常 1 秒内完成
docker ps -a --filter name=web  # STATUS 为 Exited (0)
docker start web
docker restart web
docker inspect web --format '{{.State.Status}}'
```

### 8.2 实操二：交互式容器里体验隔离

```bash
docker run -it --rm --name shell-demo ubuntu:24.04 bash
```

进入容器后依次执行，观察与宿主机的差异：

```bash
id                               # uid=0(root)，只是默认容器 root，并非宿主机 root
hostname                         # 随机容器 ID
uname -r                         # 与宿主机相同
ls -l /proc/1/ns/                # 独立 pid 等命名空间
ps -ef && echo $$                # 只有 bash、ps 与 shell 自身，PID 很小
exit
```

想验证“共享内核”，另开一个宿主机终端执行 `uname -r` 对比即可。退出后因为带了 `--rm`，容器自动删除；不带 `--rm` 会留下一个 `Exited` 容器，需 `docker rm` 清理。`docker logs` 默认读取的日志文件位于 `/var/lib/docker/containers/<容器ID>/<容器ID>-json.log`。

### 8.3 实操三：生命周期全流程（create → start → exec → stop → rm）

```bash
docker create --name lifecycle-demo alpine:3.22 sleep 300
docker start lifecycle-demo
docker ps --filter name=lifecycle-demo            # 状态 Up
docker exec lifecycle-demo sh -c 'echo "hello from $(hostname)"'   # 执行一次性命令
docker stop lifecycle-demo
docker ps -a --filter name=lifecycle-demo        # 状态 Exited (0)
docker rm lifecycle-demo
docker ps -a --filter name=lifecycle-demo        # 输出为空；Create→Start→Exec→Stop→Rm 走完
```

### 8.4 实操四：验证重启策略与退出码

```bash
docker run --rm alpine:3.22 sh -c 'exit 3'; echo "exit=$?"     # exit=3
docker run -d --name restart-demo --restart on-failure:3 alpine:3.22 sh -c 'sleep 3; exit 1'
sleep 25
docker ps -a --filter name=restart-demo
docker inspect restart-demo --format 'status={{.State.Status}} exit={{.State.ExitCode}} restarts={{.RestartCount}}'
```

预期最终状态 `Exited`、`ExitCode=1`、`RestartCount=3`；若容器仍在运行，说明指数退避还没走完，再等一会儿。全部符合预期后，把 `web` 与 `limit-demo` 等实验容器按需清理：

```bash
docker rm -f web            # 实验结束后清理；加 -v 会删匿名卷，需确认数据无用
docker rm -f limit-demo
docker ps -a               # 确认无残留
```

## 九、排障表

先记住三条总原则：**查 `docker ps -a` 的状态 → 查 `docker logs`/`docker inspect` 的退出原因 → 查 `journalctl -u docker` 和 `journalctl -u containerd` 的守护进程日志**。

| 现象 | 可能原因 | 排查与处理 |
| --- | --- | --- |
| `Cannot connect to the Docker daemon` / `Is the docker daemon running?` | 服务没启动、用户无权访问 socket、`DOCKER_HOST` 指错 | `sudo systemctl status docker`；`journalctl -u docker -n 100`；`echo $DOCKER_HOST`；`sudo systemctl enable --now docker` |
| `permission denied while trying to connect to the Docker daemon socket` | 当前用户不在 docker 组或组未生效 | `id` 看有无 docker；`sudo usermod -aG docker $USER` 后重新登录或 `newgrp docker` |
| 安装时报包冲突 `runc`/`podman-docker`/`docker.io` | 发行版自带容器软件包 | 按 3.2/3.3 的顺序先卸载冲突包；确认没有业务依赖；别用 `--force` 硬装 |
| 容器刚起就退出（`Exited (1)` 等） | 主命令报错/配置错误/依赖缺失 | `docker ps -a` 看退出码；`docker logs 容器`；`docker inspect`；前台调试：`docker run --rm -it 镜像 sh` 再手动执行入口命令 |
| `Exited (127)` | 命令不存在 | 检查 `CMD`/`ENTRYPOINT` 拼写；精简镜像可能没有 bash/shell；检查可执行文件权限与架构是否匹配 |
| `Exited (137)` / `OOMKilled=true` | 超过内存限制、被 kill、stop 超时 | `docker inspect -f '{{.State.OOMKilled}}'`；`dmesg \| grep -i oom`；调高 `--memory` 或优化应用；Java 要设堆上限 |
| 容器运行中但端口访问不通 | 容器内监听地址不是 `0.0.0.0`；端口映射写错；防火墙/云安全组；nftables 兼容问题 | `docker port 容器`；`docker exec 容器 sh -c 'wget -qO- http://127.0.0.1:80'`；`sudo ss -lntp \| grep 8080`；`sudo iptables -t nat -L DOCKER -n \| head`；检查云安全组 |
| 宿主机能 curl，外部不能 | 映射到 `127.0.0.1`；防火墙策略；SELinux 阻断 | `docker ps` 看 `PORTS` 是否 `0.0.0.0`；`firewall-cmd --list-all`；`ausearch -m avc -ts recent` |
| `docker pull` 超时或 `TLS handshake timeout` | 网络不通、DNS 问题、镜像源不稳定 | 先 `curl -I https://registry-1.docker.io/v2/` 与 `getent hosts registry-1.docker.io`；配置代理或镜像加速（2、3 篇）；`docker pull 镜像` 单独看报错 |
| `no space left on device` | 镜像/容器/日志占满 `/var/lib/docker` | `df -h /var/lib/docker`；`docker system df -v`；`du -sh /var/lib/docker/*`；`docker image prune -a`（先确认无用）、`docker system prune`（慎用）、重建容器加日志轮转 |

端口被占用时用 `sudo ss -lntp | grep :8080` 找占用进程；改 `daemon.json` 后务必校验 JSON 语法并重启 docker（`docker info` 核对）。容器 DNS 问题见第 3 篇。

## 十、安全最佳实践

1. **进程与权限**：镜像用 `USER` 以普通用户运行；不加 `--privileged`，需要时 `--cap-drop ALL` 后按需 `--cap-add`；加 `--security-opt no-new-privileges:true`；非必要不挂载 `/var/run/docker.sock`、`/etc`、`/`，挂载默认加 `:ro`，可用 `--read-only` 加单独可写的 `--tmpfs`/卷。
2. **网络暴露**：不监听 `2375`，只保留并保护 `/var/run/docker.sock`；端口先绑定回环、再按来源放行；容器间通信用自定义网络（第 3 篇），不滥用 `--network=host`。
3. **镜像可信**：只用受信仓库镜像，固定 tag 或 digest；密钥不进镜像层与构建参数（`--build-arg` 也可能被 `docker history` 看到，第 2 篇）；构建与部署之间用 `docker scout`、Trivy、Grype 等扫描并及时重建补丁镜像（安装命令以各自官方仓库为准）。
4. **宿主与可观测**：控制 docker 组、`/var/lib/docker`、socket 的访问并审计；保持 Engine、containerd、内核更新；用 `--memory`/`--pids-limit`/`--cpus` 限制爆炸半径，日志轮转防磁盘打满；集中采集日志，监控 `docker events`、重启次数、OOM 与数据目录容量。

## 十一、卸载与回滚

只是配置错了，优先把 `/etc/docker/daemon.json` 改回合法值并 `systemctl restart docker`；严重破坏时用虚拟化平台快照回滚。确实要彻底卸载（**会失去本机全部镜像、容器、卷，先备份**）：

```bash
sudo systemctl stop docker docker.socket containerd
# Ubuntu
sudo apt purge -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin docker-ce-rootless-extras
sudo rm -f /etc/apt/sources.list.d/docker.sources /etc/apt/keyrings/docker.asc
# Rocky
sudo dnf remove -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin docker-ce-rootless-extras
sudo rm -f /etc/yum.repos.d/docker-ce.repo
# 两发行版相同，危险：仅在确认不再需要任何数据时执行
sudo rm -rf /var/lib/docker /var/lib/containerd
```

只想卸载软件、保留数据时，不要删 `/var/lib/docker` 与 `/var/lib/containerd`，重装后镜像与容器仍在（版本跨度大时先看发行说明）。删除前先 `docker ps -a`、`docker image ls`、`docker volume ls` 记录清单并确认卷备份可用。

## 十二、自测与过关清单

### 自测题（先自己回答，再对照正文）

1. 为什么容器里的 `uname -r` 和宿主机一样？要在容器里换一个内核需要怎么做？
2. `dockerd`、`containerd`、`runc`、`containerd-shim-runc-v2` 各自的职责是什么？`runc` 启动后为什么看不到它了？
3. 哪些 Namespace 负责隔离主机名、网络、挂载点、进程号？Cgroup 和 Namespace 的区别用一句话说。
4. `docker run --cpus 0.5 --memory 128m` 在 Cgroup v2 下分别写入了哪两个文件、内容是什么？
5. 镜像有几层？容器修改一个文件时，镜像层会变吗？容器删除后可写层还在吗？
6. 退出码 137 和 143 分别通常意味着什么？如何确认一个容器是否被 OOM 杀掉？
7. `docker stop` 和 `docker kill` 的区别？`--restart always` 与 `unless-stopped` 在手动停止后有什么差别？
8. 为什么不能用“我在防火墙里没放行 8080”来证明容器端口不会暴露？正确做法是什么？

参考答案要点：1）共享宿主机内核；要换内核只能用虚拟机或升级宿主机内核。2）见 2.1/2.2；runc 设置完 ns/cgroup 后 `exec` 应用并退出，shim 负责后续。3）uts、net、mnt、pid；Namespace 管视图，Cgroup 管资源用量。4）`cpu.max`=`50000 100000`、`memory.max`=`134217728`（systemd 驱动路径下）。5）只读多层 + 可写层；镜像层不变，可写层随容器删除丢失。6）137 SIGKILL/OOM，143 SIGTERM；看 `docker inspect` 的 `State.OOMKilled`/`ExitCode` 与日志。7）stop 先 TERM 后 KILL，kill 直接 KILL；always 手动 stop 后重启 dockerd 会被拉起，unless-stopped 不会。8）Docker 发布端口会绕过 ufw/firewalld 的常规规则，应绑定回环并用 DOCKER-USER/安全组控制。`docker logs` 只读主进程 stdout/stderr，应用把日志写到文件时需改为输出到控制台或挂卷收集。

### 过关清单

- [ ] 能口述容器与虚拟机在隔离对象、内核、启动速度、安全边界上的差异。
- [ ] 能画出 Client → dockerd → containerd → shim → runc → 应用 的调用链，并在宿主机 `ps` 中找到对应进程。
- [ ] Ubuntu 24.04 与 Rocky 10 均按官方仓库装好 Docker，`docker version` 的 Client 与 Server 都有输出；处理过 `docker.io`/`podman-docker`/`runc` 冲突；知道 docker 组等价 root。
- [ ] `docker run --rm hello-world` 成功；普通用户不加 sudo 也能执行 `docker ps`。
- [ ] 用 `uname -r`、`ls -l /proc/self/ns`、`hostname` 验证了 Namespace 隔离；用 `stat -fc %T /sys/fs/cgroup` 确认 v2，并在 `/sys/fs/cgroup/system.slice/docker-<ID>.scope/` 读到 `cpu.max`、`memory.max`、`pids.max`；知道 user namespace 默认未开启。
- [ ] 会用 `docker diff` 观察可写层，知道镜像层只读、容器删除后数据丢失；完成 nginx 与交互式容器两个实操，会看 `docker logs`、`docker inspect`、`docker stats`、`docker port` 和 `docker top`。
- [ ] 能解释退出码 0/1/125/126/127/137/143；验证过 `on-failure:3` 的重启次数；会给容器加资源限制与日志轮转，并能定位“端口不通”“OOM”“磁盘满”三类故障。
- [ ] 实操结束已清理测试容器；知道卸载 Docker 与删除数据目录的风险和回滚办法。
