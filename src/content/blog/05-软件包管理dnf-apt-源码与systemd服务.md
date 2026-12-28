---
title: "软件包管理 dnf-apt-源码与 systemd 服务"
description: "围绕「软件包管理 dnf-apt-源码与 systemd 服务」展开。安装完毕的守护进程，则统一由 PID=1 的 systemd 进行生命周期、依赖关系、并发启动与 CGroup 资源隔离管理。文中按原理、核心要点、实操命令与配置、易错坑点及验证步骤组织，关键命令与配置可直接对照环境复用。"
pubDate: 2026-12-24
tags: ["Linux","DNF","APT","源码编译","systemd"]
---

> **标签** ｜ Linux · DNF · APT · 源码编译 · systemd
>
> **摘要** ｜ 围绕「软件包管理 dnf-apt-源码与 systemd 服务」展开。安装完毕的守护进程，则统一由 PID=1 的 systemd 进行生命周期、依赖关系、并发启动与 CGroup 资源隔离管理。文中按原理、核心要点、实操命令与配置、易错坑点及验证步骤组织，关键命令与配置可直接对照环境复用。

---

# 软件包管理 dnf-apt-源码与 systemd 服务

> 本文面向 Linux 与云原生运维、SRE 工程师，系统梳理「软件包管理 dnf-apt-源码与 systemd 服务」的原理、关键概念与生产配置。文中保留可直接复用的命令、配置与报错信息，并给出易错坑点与验证步骤，适合对照环境逐项上机实践。

## 一、原理与核心概念

> **原理说明**
> Linux 软件安装本质上只有两条路径：**二进制包安装**（由上游提前编译好并打包，分为**离线底层工具** `rpm`/`dpkg` 与**在线依赖解析器** `dnf`/`yum`/`apt`）以及**源码编译安装**（`./configure → make → make install`，可高度定制功能与统一安装目录，但后期升级卸载管理成本高）。
> 安装完毕的守护进程，则统一由 **PID=1 的 `systemd`** 进行生命周期、依赖关系、并发启动与 CGroup 资源隔离管理。

### 包管理器工作架构（仓库元数据 + 依赖自动求解）

```mermaid
flowchart LR
    C["客户端主机\n(dnf/yum 或 apt)"] -- "1. 拉取 repodata / InRelease 索引" --> R["软件源仓库\n(国内镜像 / 本地光盘 / 内网自建)"]
    R -- "2. 缓存至 /var/cache/dnf 或 /var/lib/apt" --> C
    C -- "3. 本地求解依赖关系并下载包" --> P["rpm / deb 软件包"]
    P -- "4. 调用底层工具解包落盘" --> D["rpm / dpkg 数据库登记"]
```

### `systemd` 三级 Unit 文件覆盖优先级

```mermaid
flowchart LR
    A["/usr/lib/systemd/system/\n(或 /lib/systemd/system/)\n软件默认模板 — 优先级最低"] --> B["/etc/systemd/system/\n管理员定制与 enable 软链 — 优先级较高"]
    B --> C["/run/systemd/system/\n运行时临时生成 — 优先级最高(重启丢失)"]
```

> **我的理解**
> 可以把 `rpm`/`dpkg` 比作“手动搬运工”——你给它一个安装包它就解压落盘，一旦缺零件（依赖）立刻罢工；`dnf`/`apt` 则是“智能采购管家”——先读仓库目录清单（`makecache` / `update`），自动算齐所有依赖一并买回来再交给搬运工安装。至于 `systemd`，就是机房的总调度室：**开机并行拉起、挂了自动重启、谁先谁后全写在 `.service` 调度单里**。

## 二、核心要点

### Rocky（RHEL 系）与 Ubuntu（Debian 系）包管理全景对照

| 操作维度 | Rocky Linux 9 (`rpm` / `dnf`) | Ubuntu 24.04 (`dpkg` / `apt`) |
| :--- | :--- | :--- |
| 离线安装 | `rpm -ivh pkg.rpm` | `dpkg -i pkg.deb` |
| 离线卸载 | `rpm -evh pkg` | `dpkg -r pkg`（保留配置）/ `-P`（彻底清） |
| 查包已安装文件 | `rpm -ql pkg` | `dpkg -L pkg` |
| **根据文件反查所属包** | `rpm -qf /path/file`（或 `dnf provides`） | `dpkg -S /path/file` |
| 查看包信息 | `rpm -qi pkg` | `dpkg -s pkg` |
| 仓库主配置 | `/etc/yum.conf`（软链 `dnf/dnf.conf`）、`/etc/yum.repos.d/*.repo` | `/etc/apt/sources.list`、`/etc/apt/sources.list.d/*.list` |
| 刷新源缓存 | `dnf clean all && dnf makecache` | `apt update` |
| 在线安装 / 卸载 | `dnf install -y pkg` / `dnf autoremove pkg` | `apt install -y pkg` / **`apt purge pkg`**（连配置删） |
| 在线升级 / 搜索 | `dnf update pkg` / `dnf search kw` | `apt upgrade` / `apt search kw` |
| 列出可用版本 | `dnf list --showduplicates pkg` | `apt-cache madison pkg` |
| 安装后服务默认状态 | **默认不启动、不自启**（需手动 `enable --now`） | **默认立即启动并自启** |

### Rocky `repo` 关键概念与内置变量

- **Rocky 9 仓库分区**：`BaseOS`（OS 核心组件与内核）+ `AppStream`（用户级应用、数据库、语言运行时）+ `extras`（扩展包），三者互补。
- **内置变量**：`$releasever`（系统大版本）、`$basearch`（基本架构 `x86_64`/`aarch64`）。
- **核心规则**：`baseurl=` 指向的路径**必须是包含 `repodata/` 目录的那一层**。

### `apt remove` vs `apt purge` 差异

| 命令 | 删除核心程序文件 | 删除系统级配置文件 | 删除用户自定义目录（如 `/var/www/html`） |
| :--- | :--- | :--- | :--- |
| `apt remove` | ✅ | ❌ | ❌ |
| `apt purge` | ✅ | ✅ | ❌（非空目录需人工核查清理） |

### 源码编译三板斧与 `systemd` Unit 核心类型

- **源码安装三步**：`./configure --prefix=...`（环境探测、选特性、生成 `Makefile`） → `make -j$(nproc)`（调用 gcc 多核编译） → `make install`（将产物拷贝至目标路径）。
- **常见 Unit 类型**：`.service`（系统服务）、`.socket`（延迟按需激活）、`.target`（运行级别集合，如 `multi-user.target`≈init 3、`graphical.target`≈init 5）、`.mount`、`.timer`（替代 cron 的定时器）、`.slice`（CGroup 资源限制）。
- **`systemctl status` 核心字段**：`LOAD`（`loaded`/`not-found`/`masked`）、`ACTIVE`（`active`/`inactive`/`failed`/`reloading`）、`SUB`（`running`/`dead`/`exited`）。

## 三、实操命令与配置

### Rocky 定制国内源与本地光盘源

```bash
# 1. 备份默认源并创建国内镜像源（以 Rocky 9 为例）
mkdir -p /etc/yum.repos.d/backup
mv /etc/yum.repos.d/*.repo /etc/yum.repos.d/backup/

cat > /etc/yum.repos.d/rocky-mirror.repo <<'EOF'
[baseos]
name=Rocky Linux $releasever - BaseOS
baseurl=https://mirrors.aliyun.com/rockylinux/$releasever/BaseOS/$basearch/os/
enabled=1
gpgcheck=0

[appstream]
name=Rocky Linux $releasever - AppStream
baseurl=https://mirrors.aliyun.com/rockylinux/$releasever/AppStream/$basearch/os/
enabled=1
gpgcheck=0

[extras]
name=Rocky Linux $releasever - Extras
baseurl=https://mirrors.aliyun.com/rockylinux/$releasever/extras/$basearch/os/
enabled=1
gpgcheck=0
EOF

# 2. 离线场景：挂载 ISO 并配置本地光盘源
mount /dev/cdrom /mnt
cat > /etc/yum.repos.d/cdrom.repo <<'EOF'
[cdrom-baseos]
name=cdrom baseos
baseurl=file:///mnt/BaseOS/
enabled=1
gpgcheck=0
[cdrom-appstream]
name=cdrom appstream
baseurl=file:///mnt/AppStream/
enabled=1
gpgcheck=0
EOF

# 3. 刷新缓存并常用查询
dnf clean all && dnf makecache
dnf repolist -v
dnf provides */ifconfig                     # 反查命令由哪个包提供
dnf install -y --downloadonly --downloaddir=/tmp/pkg httpd
dnf history list                            # 查看安装事务历史，支持 undo 回滚
```

### Ubuntu APT 源管理与残留/依赖修复

```bash
# 1. 检查/编辑源并刷新缓存
apt edit-sources
apt update
apt-cache stats
apt-cache madison nginx
apt-cache depends nginx

# 2. 彻底清理软件及 rc 状态残留配置文件
apt purge -y nginx
apt autoremove -y
apt purge -y $(dpkg -l | awk '/^rc/ {print $2}')

# 3. 修复依赖中断（安装报 Unmet dependencies 时必用）
apt --fix-broken install                    # 等价于 apt -f install
```

### 源码编译安装 Nginx 标准流程（统一规范目录）

```bash
# 1. 安装编译依赖（Rocky 示例；Ubuntu 用 gcc make libpcre3-dev zlib1g-dev libssl-dev）
dnf install -y gcc make pcre-devel zlib-devel openssl-devel tar wget

# 2. 下载解压并执行三板斧
cd /usr/local/src
wget https://nginx.org/download/nginx-<VERSION>.tar.gz
tar -xf nginx-<VERSION>.tar.gz && cd nginx-<VERSION>
./configure --prefix=/data/server/nginx --with-http_ssl_module --with-http_stub_status_module
make -j$(nproc)
make install

# 3. 加入 PATH 与 man 文档
echo 'export PATH=/data/server/nginx/sbin:$PATH' >> /etc/bashrc
source /etc/bashrc
nginx -V                                    # 查看编译参数
```

### `systemctl` 高频管理与自定义 `.service` Unit 文件

```ini
# /etc/systemd/system/custom-nginx.service
[Unit]
Description=Custom Compiled Nginx Web Server
Documentation=https://nginx.org/en/docs/
After=network-online.target remote-fs.target
Wants=network-online.target

[Service]
Type=forking
PIDFile=/data/server/nginx/logs/nginx.pid
ExecStartPre=/data/server/nginx/sbin/nginx -t
ExecStart=/data/server/nginx/sbin/nginx
ExecReload=/data/server/nginx/sbin/nginx -s reload
ExecStop=/bin/kill -s QUIT $MAINPID
Restart=on-failure
RestartSec=5s
LimitNOFILE=65535

[Install]
WantedBy=multi-user.target
```

```bash
# 修改或新增 unit 文件后，必须先 daemon-reload 再启动！
systemctl daemon-reload
systemctl enable --now custom-nginx.service
systemctl status custom-nginx.service
systemctl is-active custom-nginx.service    # 返回 active 且 $?=0（inactive 返回 $?=3）
systemctl is-enabled custom-nginx.service
systemctl --failed --type=service           # 快速排查所有启动失败服务
systemctl list-dependencies custom-nginx.service

# 彻底锁定禁用某个危险/冲突服务（软链到 /dev/null，防止手工或依赖拉起）
systemctl mask rpcbind.service
systemctl unmask rpcbind.service
```

## 四、易错坑点与排障

> **风险与坑点**
> 1. **修改 `.service` 文件后忘记 `systemctl daemon-reload`**：直接 `restart` 会弹黄色警告 `changed on disk. Run 'systemctl daemon-reload'`，且新参数不会生效。
> 2. **Rocky 装完软件以为就跑起来了**：与 Ubuntu 不同，Rocky/RHEL 系安装完 Nginx/Redis/MariaDB 后**默认不启动**，必须手动 `systemctl enable --now <svc>` 并通过 `ss -lntp` 确认端口监听。
> 3. **源码安装与包管理器混装冲突**：卸载不彻底（有残留配置或旧进程占着 `80` 端口），新服务看似启动或报错 `Address already in use`，必须用 `ps`/`ss` 查清进程真实路径（`ls -l /proc/<PID>/exe`）。
> 4. **自建或定制 repo 时 `baseurl` 写错层级**：`baseurl` 必须指向 `repodata/` 的**父目录**，写到 `Packages/` 子目录会报 `Failed to download metadata`。
> 5. **Ubuntu `apt install` 报 `Unmet dependencies`**：强装中断会卡住所有后续 `apt` 操作，按顺序执行 `dpkg --configure -a` → `apt --fix-broken install` 修复依赖状态后再重装。
> 6. **非 systemd 托管的进程无法用 `systemctl` 管理**：直接手工 `./nginx` 拉起的进程，`systemctl status` 会显示 `inactive`，生产中务必统一收编至 `.service` Unit 文件。
> 7. **Snap 挂载产生大量 `/dev/loop*`**：Ubuntu 默认带 Snap（基于只读 `squashFS`），最小化服务器若无需 Snap 可清理以保持 `df`/`lsblk` 清爽。

## 五、验证方式

> **验证步骤**
> 1. **源可用性验证**：Rocky 执行 `dnf repolist --enabled && dnf makecache` 无报错；Ubuntu 执行 `apt update` 正常拉取索引。
> 2. **文件反查与依赖验证**：执行 `rpm -qf $(which sshd)`（或 `dpkg -S $(which sshd)`）验证可反查出 `openssh-server`。
> 3. **源码编译与 Unit 验证**：执行 `nginx -t` 通过语法检查 → `systemctl daemon-reload && systemctl enable --now custom-nginx` → `systemctl is-active custom-nginx` 输出 `active` 且退出码 `$? == 0`。
> 4. **服务三连查（课件推荐）**：确认任何新装服务可用必须满足：**① 查服务** `systemctl status` → **② 查进程** `ps aux | grep nginx` → **③ 查端口** `ss -lntp | grep 80`。
> 5. **Mask 测试验证**：对测试服务执行 `systemctl mask` 后确认 `ls -l /etc/systemd/system/<svc>.service` 指向 `/dev/null` 且无法 `start`，验证完立即 `unmask` 恢复。

## 六、总结与理解

记住三条生产铁律即可通吃软件与服务管理：

1. **能用标准包管理器（`dnf`/`apt`）装的，绝不轻易源码编译**；只有在需要特定版本、自定义编译模块或无外网统一目录交付时才走源码编译，且编译完立即封装成 `.service` 文件纳管。
2. **排查软件包异常先看源与缓存**（`repo` 目录层级 / `repodata` / `apt -f install`），**卸载尽量用 `purge`/`autoremove` 避免脏配置残留**。
3. **服务管理牢记覆盖顺序与重载**：定制文件永远放 `/etc/systemd/system/`（不直接改 `/usr/lib/`，避免包升级被覆盖），改完必跑 `systemctl daemon-reload`。

> **我的理解**
> 把 `systemd` 的 `[Unit] / [Service] / [Install]` 三段想成一份标准“入职登记表”：`[Unit]` 写**我是谁、等谁上班后再开工**，`[Service]` 写**怎么启动/重载/停止、挂了多久拉起**，`[Install]` 写**归哪个开机启动目标（target）管**。这样写自定义服务永远不用死背模板。
