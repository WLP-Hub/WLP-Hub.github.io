---
title: "用户组权限、特殊权限位与 Vim 编辑"
description: "梳理四大账户配置文件、UID/GID 分段与用户组全生命周期管理，讲清 rwx 对文件与目录的不同含义、umask 与 SUID/SGID/Sticky 特殊权限位，并附 Vim 三大模式与常用编辑技巧。"
pubDate: 2026-12-24
tags: ["Linux","用户权限","Vim","Shell"]
---

> **标签** ｜ Linux · 用户权限 · Vim · Shell
>
> **摘要** ｜ 围绕「用户组权限、特殊权限位与 Vim 编辑」展开。Linux 是一个多用户、多任务操作系统。文中按原理、核心要点、实操命令与配置、易错坑点及验证步骤组织，关键命令与配置可直接对照环境复用。

---

# 用户组权限、特殊权限位与 Vim 编辑

> 本文面向 Linux 与云原生运维、SRE 工程师，系统梳理「用户组权限、特殊权限位与 Vim 编辑」的原理、关键概念与生产配置。文中保留可直接复用的命令、配置与报错信息，并给出易错坑点与验证步骤，适合对照环境逐项上机实践。

## 一、原理与核心概念

> **原理说明**
> Linux 是一个多用户、多任务操作系统。内核判定“某个进程能否操作某个文件”时，并不识别用户名字符串，而是依据该进程**安全上下文（Security Context）**中携带的 **UID（用户 ID）** 和 **GID（组 ID）**，按 **属主（u） → 属组（g） → 其他人（o）** 的顺序进行**首次匹配**权限检查。一旦命中其中一类身份（即便该类权限比后续类别更小），就不再向下匹配。

### 四大核心账户配置文件机制

| 文件路径 | 默认权限 | 字段格式（`:` 分隔） | 核心职责 |
| :--- | :--- | :--- | :--- |
| `/etc/passwd` | `644` | `用户名:x:UID:GID:描述:家目录:登录Shell` | 账户基本信息（所有人可读，`x` 表示密码在 shadow 中） |
| `/etc/shadow` | `000` 或 `640` | `用户名:加密哈希:上次改密:最短:最长:警告:宽限:过期:` | 存放加盐哈希密码与过期策略（仅 root 可读写） |
| `/etc/group` | `644` | `组名:x:GID:附加成员列表` | 用户组信息及附加组成员 |
| `/etc/gshadow` | `000` 或 `640` | `组名:组密码:组管理员:附加成员列表` | 组密码与组管理员信息 |

> **我的理解**
> 可以把 `/etc/passwd` 看作公司的“公开花名册”，所有人都能查到张三的工号（UID）、部门（GID）和工位（家目录）；`/etc/shadow` 则是老板保险柜里的“门禁密码本”，普通员工绝无权偷看。至于 `/usr/bin/passwd` 之所以能让普通人改自己的密码，靠的是给程序本身盖了一张“临时钦差令牌”——也就是 **SUID** 特殊权限。

### 普通权限、umask 计算与三大特殊权限位

文件的默认创建权限由系统基值与 **umask（权限掩码）** 决定：**普通文件基值为 `666`**（默认不赋予执行权 `x`，提升安全性），**目录基值为 `777`**。最严谨的算法是**按位去除**（`基值 & ~umask`），当 umask 各位置为偶数时才等价于算术减法（如 `022`：`666 - 022 = 644`、`777 - 022 = 755`）。

```mermaid
flowchart LR
    A["进程访问文件"] --> B{"UID == 0 (root)?"}
    B -- 是 --> C["绕过常规 rwx 限制\n(仍受 chattr +i/+a 与 SELinux 制约)"]
    B -- 否 --> D{"进程 UID == 文件属主?"}
    D -- 是 --> E["仅按属主(u)权限判定"]
    D -- 否 --> F{"进程 GID/附加组 == 文件属组?"}
    F -- 是 --> G["仅按属组(g)权限判定"]
    F -- 否 --> H["按其他人(o)权限判定"]
```

### Vim 三大模式转换模型

```mermaid
stateDiagram-v2
    [*] --> 命令模式: vim filename
    命令模式 --> 编辑模式: i / a / o / I / A / O
    编辑模式 --> 命令模式: Esc
    命令模式 --> 末行模式: : 或 / 或 ?
    末行模式 --> 命令模式: Esc 或 Enter
    命令模式 --> 可视化模式: v / V / Ctrl+v
    可视化模式 --> 命令模式: Esc
    末行模式 --> [*]: :wq / :q! / :x
```

## 二、核心要点

### UID/GID 分段规则与安全机制对比

- **UID 分类**：`0` 超级用户 `root`；`1–999` 系统/服务用户（如 `nginx`、`sshd`，Shell 常为 `/sbin/nologin` 禁止登录，CentOS 6 以前为 `<500`）；`1000+` 普通登录用户。
- **发行版差异**：
  - **Rocky Linux 9**：`useradd` 默认自动创建**同名私有组**并创建家目录（从 `/etc/skel/` 复制 `.bashrc` 等模板文件）；默认 Shell `/bin/bash`；强安全框架为 **SELinux**（`getenforce` / `setenforce 0|1`）。
  - **Ubuntu 24.04**：`useradd` 默认**不创建家目录**，需显式加 `-m` 参数（或使用交互式的 `adduser`）；默认 Shell 常为 `/bin/sh`；强安全框架为 **AppArmor**。
- **删除用户与组的关键行为**：
  - `userdel user1` 保留家目录；`userdel -r user1` 连同家目录与邮件池一并删除。
  - 若强制删除主组 `groupdel -f group1`，原属该组的文件与用户会变为裸 **GID 数字**；之后若新建同 GID 新组，原数据权限会自动归属新组（生产审计大坑！）。

### `rwx` 对普通文件 vs 目录的本质区别（高频面试题）

| 权限 | 对普通文件的作用 | 对目录的作用 |
| :--- | :--- | :--- |
| **`r` (4)** | 读取文件内容（`cat`、`less`、`grep`） | 列出目录内文件名列表（`ls`） |
| **`w` (2)** | 修改文件内容（`vim`、`>`、`>>`），**不能决定是否可删自身** | 在目录内**创建、删除、重命名**文件或子目录（必须配合 `x` 生效） |
| **`x` (1)** | 作为程序或脚本直接执行（`./script.sh`） | **进入目录**（`cd`）及访问目录内文件 inode 的“通行证” |

### 三大特殊权限位与扩展属性（`SUID` / `SGID` / `Sticky` / `chattr`）

| 特殊权限 | 八进制 | 符号位 | 作用于 | 核心效果 | 无 `x` 位显示 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **SUID** | `4xxx` | `u+s` | 可执行二进制文件 | 运行期间临时拥有**文件属主**权限（如 `/usr/bin/passwd`） | 大写 `S` |
| **SGID** | `2xxx` | `g+s` | 目录（最常用）/ 二进制 | 目录内新建文件自动**继承目录属组**，便于团队协作 | 大写 `S` |
| **Sticky Bit** | `1xxx` | `o+t` | 目录（如 `/tmp`） | 共享目录下所有人可建文件，但**仅文件属主/目录属主/root 可删** | 大写 `T` |

### `D04/作业题.md` 核心考点精华梳理

1. 普通用户无法读取 `/etc/shadow`，因为其权限通常为 **`000`/`600`/`640`** 且属主为 `root`。
2. 查看文件详细权限用 `ls -l /var/log/syslog`。
3. 让 `alice` 只读 `bob` 的 `report.txt` 且不能修改/删除：将 `alice` 加入 `bob` 的用户组，设权限为 **`640`**（最小权限原则）。
4. 共享目录 `/shared` 允许所有人建文件但仅属主可删自己文件：执行 **`chmod 1777 /shared`**（`drwxrwxrwt`）。
5. 数据库配置 `db.conf` 要求属主读写、属组只读、其他人无权限：**`chmod 640 db.conf`**。
6. `lsattr` 显示 `----i---------` 属性：文件不可被修改、删除、重命名或创建硬链接，**即使 root 也需先 `chattr -i`**。
7. Vim 高频考点：撤销上一次操作用 **`u`**；复制当前行并粘贴到下一行用 **`yy` → `p`**；强制保存退出用 **`:wq!`**。

## 三、实操命令与配置

### 用户与用户组全生命周期管理

```bash
# 1. 用户组管理
groupadd -g 10086 devops               # 创建指定 GID 的组
groupadd -r svcgrp                     # 创建系统组（GID < 1000）
gpasswd -a alice devops                # 将 alice 加入附加组 devops
gpasswd -d alice devops                # 将 alice 移出附加组
groupmems -g devops -l                 # 查看 devops 组成员
groupdel devops                        # 删除组（若为主组且有成员则拒绝）

# 2. 用户创建、查询与修改
useradd -m -u 1050 -g devops -G wheel -s /bin/bash ops1
useradd -r -s /sbin/nologin appuser    # 创建不可登录的服务账户
useradd -D                             # 查看创建用户默认模板（/etc/default/useradd）
getent passwd ops1                     # 精准查询用户信息
id -nG ops1                            # 仅显示用户所属的全部组名
usermod -L ops1                        # 锁定用户（/etc/shadow 密码前加 !）
usermod -U ops1                        # 解锁用户

# 3. 密码设置与随机强密码生成（脚本自动化常用）
passwd ops1                            # 交互式修改密码
echo "ops1:<STRONG_PASSWORD>" | chpasswd             # 通用批量改密（推荐）
chpasswd < user_pass_list.txt                        # 文件格式：用户名:密码
echo "<STRONG_PASSWORD>" | passwd --stdin ops1       # 仅 RHEL/Rocky 系支持
tr -dc 'A-Za-z0-9_!@#$%^&*' < /dev/urandom | head -c 16
openssl rand -base64 12

# 4. 安全删除用户
userdel -r ops1                        # 删除用户及其家目录与邮件目录
```

### 权限、属主、`umask` 与特殊权限位实战

```bash
# 1. 属主/属组修改
chown root:devops /data/app            # 同时改属主和属组
chown -R appuser:appgrp /data/app      # 递归修改整个目录树
chown :devops file.txt                 # 仅改属组（等价 chgrp devops file.txt）

# 2. 权限修改（数字法与符号法）
chmod 640 /etc/app/db.conf             # rw-r-----
chmod 750 /data/app/bin                # rwxr-x---
chmod u=rwx,g=rx,o= script.sh          # 符号法精确赋值
chmod a+x /usr/local/bin/mytool        # 所有人增加执行权限

# 3. umask 查看与临时隔离修改
umask                                  # 默认常见 0022
umask -S                               # 符号显示（如 u=rwx,g=rx,o=rx）
( umask 077; touch /tmp/secret.key )   # 子 Shell 中以 600 权限创建密钥，不污染当前终端

# 4. 特殊权限位配置与全局审计
chmod g+s /data/shared_team            # 等价 chmod 2770，新建文件继承目录属组
chmod 1777 /shared                     # Sticky 位：仅属主/root 可删他人文件
find / -perm -4000 -type f 2>/dev/null # 审计全系统 SUID 可执行文件（安全基线必查）
find / -perm -2000 -type f 2>/dev/null # 审计全系统 SGID 可执行文件

# 5. 文件扩展属性（防误删/防篡改）
chattr +i /etc/resolv.conf             # 锁定不可修改、删除、改名、建硬链
chattr +a /var/log/audit_custom.log    # 仅允许追加写（>>），禁止覆盖或删除
lsattr /etc/resolv.conf                # 查看扩展属性（i / a）
chattr -i /etc/resolv.conf             # 运维变更前先解锁
```

### Vim 高效编辑、范围替换与 `.vimrc` 定制

| 模式/操作 | 快捷键/命令 | 说明 |
| :--- | :--- | :--- |
| 打开定位 | `vim +25 file` / `vim +/err file` | 打开并直达第 25 行 / 首个匹配行 |
| 行内与全文跳转 | `^` / `$` / `gg` / `G` / `:6` | 非空行首 / 行尾 / 首行 / 尾行 / 第 6 行 |
| 复制/删除/粘贴 | `yy` / `Ndd` / `dG` / `p` / `P` | 复制行 / 删 N 行 / 删至末尾 / 下贴 / 上贴 |
| 撤销与重做 | `u` / `Ctrl+r` / `.` | 撤销 / 重做 / 重复上次修改动作 |
| 文本对象快编 | `di"` / `yi(` / `vi[` | 删引号内 / 复制括号内 / 选中方括号内 |
| 范围替换 | `:3,6s/old/new/g` / `:%s/old/new/gc` | 第 3-6 行全换 / 全文逐个确认替换 |
| 块编辑（多行注释） | `Ctrl+v` → 选行 → `I#` → `Esc Esc` | 批量在行首插入注释 `#` |
| 读写外部片段 | `:2,6w out.txt` / `:5r /etc/issue` | 选区另存 / 在第 5 行后读入外部文件 |
| 实用显示设置 | `:set nu et ts=4 sw=4 paste cul` | 行号、空格替 Tab、宽 4、粘贴防错位、高亮当前行 |

自动生成 Shell 脚本头的 `~/.vimrc` 推荐配置（来自课件并做了通用化脱敏）：

```vim
set number
set tabstop=4
set shiftwidth=4
set expandtab
set ignorecase
set hlsearch
set fileformat=unix
syntax on

autocmd BufNewFile *.sh exec ":call ShellTitle()"
function ShellTitle()
    call append(0, "#!/bin/bash")
    call append(1, "# *************************************")
    call append(2, "# * 功能: ")
    call append(3, "# * 作者: <AUTHOR_NAME>")
    call append(4, "# * 版本: ".strftime("%Y-%m-%d"))
    call append(5, "# *************************************")
    call append(6, "")
endfunction
```

## 四、易错坑点与排障

> **风险与坑点**
> 1. **切勿对普通命令（如 `cat`、`vim`、`bash`）加 `SUID`**：一旦给 `cat` 加 `u+s`，任何普通用户都能直接读取 `/etc/shadow` 甚至私钥，等同于彻底交出 root 权限。**Linux 内核默认忽略脚本文件的 SUID 位**【资料未明确，需要自行上机验证】。
> 2. **`umask` 用错算术减法**：当 `umask` 含奇数（如课件示例 `umask 123`）时，文件基值 `666` 按位屏蔽 `123` 的结果是 `644`（`-rw-r--r--`），**而不是** `666 - 123 = 543`。因为文件本来就没有 `x` 位，`666` 减去奇数会引发借位错误！牢记口诀：“**文件先算 `666 - umask`，结果哪位是奇数就加 `1`**”。
> 3. **删除正在登录的用户**：`userdel konguser` 会报错 `is currently used by process <PID>`；即使加 `-f -r` 强删，其已打开的会话仍保留直至用户注销。
> 4. **给目录只配 `rw` 不配 `x`**：如 `chmod 006 /chown/dir1`，普通用户连 `cd` 都进不去，报 `Permission denied`；只配 `rx`（`005`）能 `cd` 和 `ls`，但无法创建文件。
> 5. **误开 `chattr +i` 后连 root 都改不了文件**：排查“明明是 root、`chmod 777` 后还是报 `Operation not permitted`”时，第一时间检查 `lsattr` 是否带有 `i` 或 `a`。
> 6. **Vim 直接粘贴多行代码出现阶梯状缩进**：粘贴前先执行 `:set paste`（粘贴完 `:set nopaste`），否则自动缩进会导致格式错乱。
> 7. **Vim 下 `s/a/b/` 与正则分隔符冲突**：路径中含有 `/` 时，直接改用 `#` 或 `@` 作为分隔符（如 `:%s#/usr/local#/opt/app#g`），干净且不易写错。

## 五、验证方式

> **验证步骤**
> 1. **用户与组验证**：执行 `id ops1`、`getent passwd ops1` 与 `getent shadow ops1` 检查 UID、主/附加组、Shell 及密码哈希状态（锁定为 `!`，未设密为 `!!`）。
> 2. **SGID 验证**：给协作目录加 `g+s` 后分别用 `root` 和普通用户 `touch` 新文件，`ls -l` 验证两个文件的属组均继承了该目录的属组。
> 3. **Sticky 位验证**：在 `1777` 目录内用用户 A、B 各建一个文件，以 B 身份执行 `rm` 删除 A 的文件，预期报错 `不允许的操作 / Operation not permitted`。
> 4. **不可变属性验证**：`chattr +i testfile` 后以 `root` 执行 `rm -f testfile`，预期报 `Operation not permitted`，`chattr -i` 后方可删除。
> 5. **umask 验证**：在子 Shell 执行 `(umask 123; mkdir udir; touch ufile)` 后用 `ls -ld udir ufile` 核对 `udir` 为 `rw-r-xr--`（`654`）、`ufile` 为 `rw-r--r--`（`644`）。
> 6. **Vim 模板验证**：配置 `~/.vimrc` 后执行 `vim /tmp/new_test.sh`，确认自动插入 Shebang 与头部注释块，保存后 `file` 确认无 `CRLF`。

## 六、总结与理解

Linux 权限与账户体系可以概括为“**三道防线 + 一把效率利器**”：

- **第一道防线（DAC 自主访问控制）**：`UID/GID` + `rwx` + `umask`，遵循**最小权限原则**（能给 `640` 绝不给 `644`，更不随便 `chmod 777`）。
- **第二道防线（特殊权限与扩展属性）**：`SUID`/`SGID`/`Sticky` 解决特定受控提权、协作继承与共享防误删；`chattr +i/+a` 连 root 都能约束，适合关键配置与审计日志。
- **第三道防线（MAC 强制访问控制）**：Rocky 的 `SELinux` 与 Ubuntu 的 `AppArmor`，在生产安全合规中应按策略配置，而非一味永久关闭。

> **我的理解**
> 很多初学者遇到权限报错就条件反射 `chmod 777`，这在生产环境等同于拆掉门锁。正确的排障动作是：**依次查 `ls -l`（rwx + 属主属组）→ `ls -ld` 检查父目录链是否有 `x` → `lsattr` 查 `i/a` → `getenforce` 查 SELinux**。
