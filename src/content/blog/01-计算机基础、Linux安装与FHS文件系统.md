---
title: "计算机基础、Linux 安装与 FHS 文件系统"
description: "围绕「计算机基础、Linux 安装与 FHS 文件系统」展开。操作系统本质上是以 Linux 内核为核心、由大量遵循 GNU/GPL 协议的开源软件构成的集合体。文中按原理、核心要点、实操命令与配置、易错坑点及验证步骤组织，关键命令与配置可直接对照环境复用。"
pubDate: 2026-12-24
tags: ["Linux","运维基础","FHS","IO 重定向","Shell"]
---

> **标签** ｜ Linux · 运维基础 · FHS · IO 重定向 · Shell
>
> **摘要** ｜ 围绕「计算机基础、Linux 安装与 FHS 文件系统」展开。操作系统本质上是以 Linux 内核为核心、由大量遵循 GNU/GPL 协议的开源软件构成的集合体。文中按原理、核心要点、实操命令与配置、易错坑点及验证步骤组织，关键命令与配置可直接对照环境复用。

---

# 计算机基础、Linux 安装与 FHS 文件系统

> 本文面向 Linux 与云原生运维、SRE 工程师，系统梳理「计算机基础、Linux 安装与 FHS 文件系统」的原理、关键概念与生产配置。文中保留可直接复用的命令、配置与报错信息，并给出易错坑点与验证步骤，适合对照环境逐项上机实践。

## 一、原理与核心概念

> **原理说明**
> 操作系统本质上是**以 Linux 内核为核心、由大量遵循 GNU/GPL 协议的开源软件构成的集合体**。程序想要运行在 OS 上，必须同时满足三层规范：**API（源代码级接口）**保证开发者能跨库编程，**ABI（二进制级接口）**保证编译后的 `ELF` 可执行文件能在目标 CPU 架构与内核上直接运行，而 **POSIX** 则统一了不同类 Unix 操作系统的核心接口（进程、信号、Shell、网络），实现跨平台可移植。

### ABI、API 与 POSIX 的定位差异

通过 `file` 命令可以直观看到 Linux 与 Windows 在 ABI 层面的二进制格式差异（Linux 为 `ELF`，Windows 为 `PE32`）：

```mermaid
flowchart TB
    A["应用程序源代码"] --> B["API / POSIX 标准接口\n(POSIX.1 核心 / POSIX.2 Shell与正则 / POSIX.4 网络)"]
    B --> C["编译器与链接器 (gcc / ld)"]
    C --> D["ABI 二进制规范\n(ELF 格式 / 系统调用约定 / 寄存器规则)"]
    D --> E["Linux 内核 (Kernel)\n(调度 / 内存 / VFS / 驱动)"]
    E --> F["服务器硬件\n(CPU / 内存 / 硬盘 / 网卡 / IPMI)"]
```

| 规范 | 关注层面 | 作用范围 | 核心目的 | 典型示例 |
| :--- | :--- | :--- | :--- | :--- |
| **ABI** | 二进制与底层硬件运行规范 | 特定 CPU 架构 + OS 组合 | 保障二进制兼容、动态库共享与运行效率 | Linux `ELF 64-bit x86-64` vs Windows `PE32` |
| **API** | 源代码级编程接口 | 软件库与框架内部 | 提高开发效率与代码复用，屏蔽底层实现 | glibc 函数、HTTP RESTful API |
| **POSIX** | 操作系统整体接口标准 | 跨类 Unix 操作系统 | 解决跨平台兼容性问题，实现一次编写多处编译 | `POSIX.1` 进程/信号、`POSIX.2` Shell/正则 |

### 虚拟机网络模式、快照与克隆原理

VMware Workstation 提供三种常用虚拟网络模式；**快照（Snapshot）**基于 **COW（Copy-on-Write，写时复制）** 机制，仅记录快照点之后发生变更的数据块，是实验前的“后悔药”（但不等于正式备份）。**链接克隆**共享源快照磁盘，只写入增量磁盘，速度极快但依赖原快照；**完整克隆**则是完全独立副本。

```mermaid
flowchart LR
    subgraph VM["虚拟机网卡"]
        N1["VMnet0 (桥接)"]
        N2["VMnet8 (NAT)"]
        N3["VMnet1 (仅主机)"]
    end
    N1 --> P["物理网卡 → 外部局域网 (同网段)"]
    N2 --> D["宿主机 NAT + DHCP 服务 → 外部网络"]
    N3 --> H["仅与宿主机及同网段虚机互通 (隔离)"]
```

### inode、文件类型与软硬链接本质

Linux 中每个文件由**元数据（Metadata，存放在 inode 索引节点）**和**文件内容数据（存放在 Data Block）**组成。文件系统在格式化时分配固定数量的 `inode`，每个文件/目录恰好占用 1 个 `inode`。

- **硬链接（Hard Link）**：多个文件名指向**同一个 `inode` 编号**，共享同一份数据块；只有硬链接数（Link Count）降为 `0` 且无进程打开时，数据才真正释放。**不支持跨文件系统，不支持对目录创建硬链接**。
- **软链接（Symbolic Link）**：是一个**拥有独立 `inode` 的特殊文件**，其数据内容仅为目标文件的路径字符串。文件大小等于目标路径字符数，**支持跨文件系统与目录链接**；若源文件被删除，软链接变为红色闪烁的“断链/死链”。
- **目录默认硬链接数为 `2` 的原因**：第 1 个是目录本身的名称，第 2 个是目录内部的隐藏条目 `.`（指向自己）；此后每新增一个子目录，子目录内的 `..` 会指向父目录，父目录硬链接数 `+1`。

> **我的理解**
> 把 `inode` 想象成书库里的“图书索书号”，书本身就是 Data Block。硬链接相当于给同一本书贴了两张不同书名标签，撕掉一张书还在，两张全撕且没人借阅才会销毁；软链接则是一张写着“去 A 区 3 架拿书”的便利贴，原书搬走或烧掉了，便利贴本身还在，但顺着找过去就会扑空（断链）。

## 二、核心要点

### 主流发行版与国内 OS 对比

| 体系 | 代表发行版 | 包格式/工具 | 特点与典型定位 |
| :--- | :--- | :--- | :--- |
| **RHEL 系** | Rocky Linux 9/10、openEuler | `rpm` / `dnf`（`yum`） | 企业生产主流；Rocky 对标 RHEL，CentOS 7+ 起 `/bin`、`/sbin` 软链到 `/usr/bin`、`/usr/sbin` |
| **Debian 系** | Debian、Ubuntu 24.04 LTS | `deb` / `apt`（`dpkg`） | 社区生态与 AI/开发友好；Ubuntu 默认禁止 root 密码 SSH 登录，且 `/bin` 与 `/usr/bin` 独立 |

### FHS 标准目录结构速查

| 目录 | 分类 | 核心作用 | 运维高频关注点 |
| :--- | :--- | :--- | :--- |
| `/` | 根 | 所有目录的唯一顶层起点（rootfs） | 不要在根目录下随意堆放业务数据 |
| `/boot` | 启动 | 内核 `vmlinuz`、`initramfs`、GRUB 引导文件 | 独立分区建议预留充足空间，防止内核升级写满 |
| `/etc` | 配置 | 系统与服务全局配置文件 | 变更前先备份；SSH 配置 `/etc/ssh/sshd_config` |
| `/bin` `/sbin` | 命令 | 基础用户命令与超级用户管理命令 | Rocky 中为 `/usr/bin`、`/usr/sbin` 的软链接 |
| `/usr` | 程序 | `Unix Shared Resources`，存放共享应用与库 | `/usr/share` 放帮助文档，`/usr/src` 放内核源码 |
| `/var` | 变量 | 动态变化数据（日志、缓存、邮件、数据库） | `/var/log` 极易爆盘，须配日志轮转 |
| `/proc` `/sys` | 虚拟 | 内核运行状态与硬件设备树的内存映射 | 伪文件系统，不占磁盘空间，可直接读取调参 |
| `/dev` | 设备 | 块设备（如 `/dev/sda`）与字符设备文件 | `devtmpfs` 管理，禁止在 `/dev` 误操作压测 inode |
| `/run` | 运行 | 系统启动以来的 PID、Socket 等临时状态 | 内存文件系统，重启清空；`/var/run` 软链至此 |
| `/opt` `/srv` | 业务 | 第三方可选软件安装目录、服务数据目录 | 生产环境常将大数据放独立盘并挂至 `/data` 或 `/srv` |
| `/mnt` `/media` | 挂载 | 手工临时挂载点、系统自动挂载可移动介质 | 挂载前确保目录已存在且最好为空目录 |
| `/tmp` | 临时 | 全局共享临时文件目录（带 Sticky 位 `1777`） | 所有人可写，禁止存放重要持久化数据 |
| `/lost+found` | 恢复 | ext 系列非正常关机后 `fsck` 找回的孤立文件 | 一般为空，切勿随意删除 |

### Linux 文件类型、颜色与 IO 文件描述符

- **文件类型标识（`ls -l` 首字符）**：`-` 普通文件、`d` 目录、`l` 符号链接、`b` 块设备（按块 4K 随机读写）、`c` 字符设备（按字符顺序读写）、`p` 管道文件（FIFO）、`s` 套接字文件（Socket）。
- **常见 `LS_COLORS` 配色**：蓝色目录、白色普通文件、浅蓝链接文件、绿色可执行文件、红色压缩包、黄色设备文件、**红底闪烁断链**。
- **三种标准 IO 与文件描述符**：`STDIN`（`0`，`/dev/stdin -> /proc/self/fd/0`）、`STDOUT`（`1`）、`STDERR`（`2`）。
- **高频考点（源自 `D02/作业题.md`）**：
  - 远程登录 Linux 服务器的标准安全方式是 **SSH 协议 + SSH 客户端**。
  - `root` 用户的 UID **固定为 `0`**；系统用户通常 `1–999`，普通用户通常 `1000+`。
  - 切换 `root` 并同时加载其环境变量应使用 `su - root`（注意 `-` 不能省）。
  - `cd ~` 回到当前用户家目录；`cd ..`（注意中间有**空格**）回到上级目录；`cd -` 回到上一次目录。
  - **相对路径**不以 `/` 开头（如 `../images/logo.png`）；`cp file1 file2` 可复制并重命名；查看 CPU 信息用 `lscpu`（而非 `free -h` / `df -h`）。
  - **Shell 并非只能交互式命令行使用**，还可以通过编写 `.sh` 脚本文件批量自动化执行。

### 常见文件通配符 vs 正则基础提示

| 通配符 | 含义 | 示例 |
| :--- | :--- | :--- |
| `*` | 匹配任意零个或多个字符（不匹配 `.` 开头隐藏文件） | `ls /data/file_type/fi*` |
| `?` | 匹配任意单个字符（1 个汉字也算 1 个字符） | `ls user?3*` |
| `[a-z]` / `[^a-l]` | 匹配范围中任意单个字符 / 取反 | `ls [n-q]*` |
| `{a..f}` | 花括号序列展开（生成/批量操作利器） | `mkdir -p /d/dir{1..7}` |
| `~` / `~user` / `~-` | 当前用户家目录 / 指定用户家目录 / 上一工作目录 | `cd ~-` |

> **实操技巧**
> 排查与自学优先级：`命令 --help` → `whatis cmd` → `man N cmd` → `/usr/share/doc/` 软件文档 → AI 工具辅助。使用 AI 工具时要牢记“**输出仅供参考、上下文给得越全越准、必须上机实测验证**”。

## 三、实操命令与配置

### 用户身份、硬件信息与时间管理

```bash
# 1. 查看硬件与系统版本信息
lscpu                          # 查看 CPU 架构、核心数、缓存
free -h                        # 查看内存与 Swap（人类可读格式）
arch                           # 查看处理器架构（如 x86_64 / aarch64）
uname -a                       # 查看完整内核版本与主机名
cat /etc/os-release            # 通用查看发行版信息

# 2. 用户身份与登录状态
whoami                         # 查看当前有效用户名
id                             # 查看当前用户 UID / GID / 附加组
w                              # 查看当前登录用户及负载、正在执行的命令
su - root                      # 完整切换至 root 并刷新环境变量

# 3. 时间与时区校准（时间漂移会导致证书校验与集群认证异常）
date "+%F %T"                  # 格式化输出当前时间
timedatectl status             # 查看时区与 NTP 同步状态
timedatectl set-timezone Asia/Shanghai
history                        # 查看历史命令（!n 调用第 n 条）
```

### 目录文件操作、文本浏览与帮助

```bash
# 1. 目录浏览与创建、复制、移动、删除
pwd                            # 显示当前工作目录绝对路径
ls -lahi                       # 列表+隐藏+可读大小+inode号
tree -L 2 /etc/systemd         # 树形查看目录（默认需安装 tree）
mkdir -p /d/dir{1..7}          # 递归 + 花括号批量建目录
touch /d/dir1/{a..f}.txt       # 批量创建空文件
cp -a src dst                  # 归档复制（保留权限、属性、时间戳、软链接）
mv old_name new_name           # 同目录重命名，跨目录移动

# 2. 文本查看与状态检查
cat -n /etc/passwd             # 显示行号查看小文件
tac file.txt                   # 按行逆序输出（最后一行先显示）
rev file.txt                   # 每行字符左右反转
less /var/log/messages         # 大文件分页浏览（/搜索，n/N跳转，q退出）
head -n 5 /etc/passwd          # 查看前 5 行
tail -f /var/log/messages      # 实时追踪日志追加（等价 journalctl -f）
file /usr/bin/ls               # 查看文件类型与 ELF ABI 信息
stat /etc/passwd               # 查看 inode、硬链接数与 atime/mtime/ctime
```

### Windows 与 Linux 文件格式差异检测与转换

Windows 换行符为 `CRLF`（`0d 0a`，即 `\r\n`），Linux 仅为 `LF`（`0a`，即 `\n`）。直接上传 Windows 脚本到 Linux 执行常报 `\r: command not found` 或解释器不存在：

```bash
# 检测换行符差异
file windows.txt
# 预期输出：windows.txt: ASCII text, with CRLF line terminators

# 十六进制核对（0d 0a 表示 CRLF，0a 表示 LF）
hexdump -C windows.txt

# 转换为 Linux LF 格式（Rocky 需 dnf -y install dos2unix）
dos2unix -k windows.txt        # -k 保留原始时间戳；-n 不覆盖源文件输出新文件

# 编码转换（如 GBK 转 UTF-8）
iconv -l                       # 列出支持编码
iconv -f GBK -t UTF-8 win.txt -o linux_utf8.txt
```

### 软硬链接、IO 重定向、子 Shell 与 Here-Doc

```bash
# 1. 硬链接与软链接创建及校验
ln file1 hard_file1                 # 硬链接（同 inode，硬链接数 +1）
ln -s /data/dir1 /data/soft_dir1    # 软链接（推荐源路径写绝对路径，避免移动断链）
readlink /data/soft_dir1            # 查看软链接真实指向
stat file1 hard_file1               # 对比 inode 号与硬链接数

# 2. 标准输出 / 标准错误分离与合并（顺序极其重要！）
/bin/bash ceshi.sh 1>> ok.log 2>> err.log     # 正确与错误分离追加
/bin/bash ceshi.sh >> all.log 2>&1            # 合并 stdout 与 stderr 追加到同一文件
/bin/bash ceshi.sh &>> all.log                # bash 简写等价写法

# 3. 临时子 Shell () 与当前 Shell {} 对比
(cd /tmp; pwd; export TMP_VAR=1) > /tmp/sub.log   # 在子 Shell 运行，不污染当前目录与变量
{ echo $BASHPID; pwd; } >> /tmp/cur.log           # 在当前 Shell 运行，影响后续环境（末尾必须有分号和空格）

# 4. Here-Doc 多行配置文件写入与 tee 分流
cat > /tmp/demo_nginx.conf <<'EOF'
server {
    listen 80;
    server_name www.example.com;
    location / {
        proxy_pass http://<BACKEND_IP>:<APP_PORT>;
    }
}
EOF
# 使用 <<- EOF 可自动忽略结尾 EOF 前的制表符 Tab（注意对空格无效）
echo "init done" | tee -a /tmp/init.log           # 同时打印到屏幕并追加到日志
```

### Ubuntu 启用 SSH 与 root 远程登录配置

```bash
# 1. 确认并启动 SSH 服务
sudo systemctl is-active ssh
sudo systemctl start ssh.service

# 2. 设置 root 密码并调整 SSH 配置（生产环境推荐 prohibit-password + 密钥登录）
sudo passwd root
sudo vim /etc/ssh/sshd_config
# 关键参数：PermitRootLogin yes（仅限实验环境；生产环境用 prohibit-password 或 no）
sudo systemctl restart ssh.service

# 3. 远程非交互执行单条命令
ssh <LOGIN_USER>@<SERVER_IP> "touch /tmp/remote_test.txt"
```

## 四、易错坑点与排障

> **风险与坑点**
> 1. **VMware 克隆后忘记改 MAC 与 IP**：克隆出的虚拟机拥有相同网卡 MAC 与 IP，同网段启动会立即引发 ARP 冲突与断网。克隆后三步曲：**重新生成 MAC → 修改静态 IP → 拍摄干净快照**。
> 2. **Ubuntu Server 无法用 root 密码 SSH 登录**：默认 `sshd_config` 为 `PermitRootLogin prohibit-password`（仅允许密钥登录，禁止密码登录），即使 `passwd root` 设好密码仍会报 `Permission denied`。生产环境切忌盲目开启 `yes`，应走普通用户 + `sudo` 或 SSH 密钥。
> 3. **inode 耗尽引发“假爆盘”（课件真实案例：MongoDB 启动报错）**：报错 `No space left on device`，但 `df -h` 显示磁盘还有 `400G` 可用！此时必须查 `df -i`——一旦小文件过多（或格式化时 `-i/-N` 设太小）导致 `IUse% = 100%`，同样无法新建任何文件。此外，`D03/create_soft.sh` 脚本演示了批量建软链压测 inode 的风险：**严禁在生产环境或 `/dev`、`/` 下直接运行**。
> 4. **文件已 `rm` 但空间不释放（课件真实案例：Jenkins 日志爆盘）**：删除 `jenkins*.log` 后 `df -h` 仍显示 `100%`，原因是 Java 进程仍持有已删除文件的句柄。必须用 `lsof | grep deleted` 找出对应 PID，通过清空文件（`> file`）、优雅重启或 `kill` 进程才能真正释放空间。
> 5. **重定向顺序写反**：`cmd 2>&1 > all.log` 是**错误写法**（先把 stderr 指向当时的终端 stdout，再把 stdout 改到文件，结果报错仍刷屏）。正确顺序永远是 `cmd > all.log 2>&1`。
> 6. **Here-Doc 结尾不顶格或用了空格**：`<< EOF` 要求结束符单独一行且顶格；`<<- EOF` 只剥离**制表符 `\t`**，不剥离空格。
> 7. **相对路径创建软链接出错**：`ln -s` 若使用相对路径，其基准是**软链接文件所在目录**，而非执行 `ln` 时的当前工作目录，极易变成断链。

## 五、验证方式

> **验证步骤**
> 1. **FHS 与二进制格式验证**：执行 `file /usr/bin/ls` 确认输出包含 `ELF 64-bit`；在 Rocky 对比 `ls -ld /bin /sbin /lib /lib64` 验证其均为指向 `usr/` 的软链接。
> 2. **软硬链接差异验证**：创建测试文件后分别建立硬链接与软链接，用 `stat` 记录并对比 `Inode` 与硬链接数；删除源文件后验证硬链接可读、软链接断链变红。
> 3. **inode 与空间双查**：执行 `df -h && df -i` 确认所有业务分区容量与 inode 使用率均低于 `80%`。
> 4. **格式转换验证**：用 `hexdump -C` 对比包含 `0d 0a` 的文件在 `dos2unix` 处理前后是否变为 `0a`。
> 5. **IO 重定向与子 Shell 验证**：分别测试 `(cd /tmp; pwd)` 与 `{ cd /tmp; pwd; }` 对当前 `pwd` 的影响；用 `> all.log 2>&1` 验证正确输出与错误信息均落入同一文件。
> 6. **SSH 状态与配置验证**：在 Ubuntu 上检查 `systemctl is-active ssh` 为 `active`，并用 `sshd -T | grep -i permitrootlogin` 核对生效策略。
> 7. **说明**：课件 `02-03 - Linux基础入门和帮助.pdf` 第 8 页为低文本/图片页（章节引导页），涉及的完整命令与图表细节 `【资料未明确，需要自行上机验证】`。

## 六、总结与理解

学完本篇后，可以建立起三条最核心的 Linux 系统心智模型：

1. **一切皆文件与分层解耦**：从 hardware → kernel (ABI) → POSIX/API → Shell，到 `/proc`、`/sys`、`/dev` 把内核状态和硬件设备都映射成文件路径，运维的大部分动作本质上都是在**读文件、改文件、管进程、管空间**。
2. **元数据与数据分离**：遇到 `No space left on device` 时，第一时间形成肌肉记忆——**三连查**：`df -h`（块空间）、`df -i`（inode 数）、`lsof | grep deleted`（已删未释放句柄）。
3. **命令即管道流**：理解 `0/1/2` 文件描述符、管道 `|`、重定向 `>` / `2>&1`、`tee` 和 `<<'EOF'`，就能把零散的基础命令串成自动化配置生成与日志收集的积木。

> **我的理解**
> 初学时很容易把 `cd ..`、`su - root`、硬/软链接、`2>&1` 当成死记硬背的零碎语法；其实只要记住“**进程默认带着 0/1/2 三根水管运行，文件由 inode 名片和数据房间组成**”，后面学权限、LVM、Shell 脚本和排障都会瞬间融会贯通。
