---
title: "01-Ansible架构、高频模块与Inventory管理"
description: "讲清 Ansible 无代理、推模式与幂等原理，实操 ansible-core 安装、SSH 专用用户与提权基线、ansible.cfg、Inventory 主机组与变量、ad-hoc 高频模块，并逐步过渡到 Playbook 与排障实践。"
pubDate: 2026-12-25
tags: ["Ansible", "自动化", "Linux", "Inventory", "运维基础"]
---
# 01 · Ansible 架构、高频模块与 Inventory 管理

自动化运维要解决的第一个问题是：**别再一台一台地 SSH 登录、复制粘贴命令**。Ansible 用“SSH + Python + YAML”就能把几十台机器上的用户、目录、软件包、服务配置成同样的状态。它不要求在被管机器上安装 Agent，学习成本低，是入门自动化最合适的工具之一。

本篇只讲“地基”：Ansible 怎么工作、怎么装、怎么连上机器、Inventory 怎么组织、ad-hoc 命令与最常用模块怎么写，以及为什么有些命令第一次执行是黄色 `changed`、第二次却变成绿色 `ok`。下一篇再讲 Playbook、Jinja2 和 Role 编排。

---

## 0. 学完这篇你能做到什么

- 说清 Ansible 的无代理、推模式、控制节点、托管节点、幂等性分别是什么意思。
- 在 Rocky Linux 10 或 Ubuntu 24.04 上安装 `ansible-core`，准备专用账户、SSH 密钥和 sudo 提权。
- 写出可用的 `ansible.cfg`，理解配置文件、Inventory、变量各自的加载位置。
- 用 INI 和 YAML 两种格式组织主机、组、父子组、host vars、group vars，并会用 host pattern 选主机。
- 用 ad-hoc 命令完成连通性测试、批量建用户、建目录、装 nginx、启服务，并通过 `--check`、`-v` 观察执行细节。
- 遇到 SSH 失败、sudo 要密码、Python 解释器找不到、SELinux 拦截、`changed` 每次都有等问题，能按排障表定位。

## 1. 环境与前置

统一使用示例网段 `192.168.10.0/24`。本文以**控制节点** `control`（Rocky Linux 10）为例，命令对 Ubuntu 24.04 同样适用，差异会单独标注。控制节点用普通用户 `ops` 登录操作，所有需要权限的命令用 `sudo`。

| 主机 | 角色 | 系统 | IP | 说明 |
| --- | --- | --- | --- | --- |
| `control` | 控制节点 | Rocky Linux 10 | 192.168.10.10 | 安装 ansible-core，存放代码与密钥 |
| `web01` | 托管节点 | Rocky Linux 10 | 192.168.10.11 | 属于 `lab-web` 组 |
| `web02` | 托管节点 | Ubuntu 24.04 | 192.168.10.12 | 属于 `lab-web` 组，用来体现发行版差异 |
| `db01` | 托管节点 | Ubuntu 24.04 | 192.168.10.13 | 属于 `lab-db` 组，本文只做连通性与分组演示 |

前置条件：

1. 三台托管节点已装好系统、设好静态 IP，且从 `control` 能解析/访问它们的 IP（`ping -c2 192.168.10.11` 成功，或云上安全组放通 22/TCP）。
2. 三台节点都安装 `openssh-server`，并允许 SSH 登录。Rocky 默认已装并启用 `sshd`；Ubuntu Server 默认已装。
3. 时间同步正常（`timedatectl` 查看），这对 SSH、证书和日志排查都有帮助。
4. 托管节点上有 Python 3（Rocky 10 和 Ubuntu 24.04 的 `/usr/bin/python3` 默认存在）。绝大多数模块要求目标主机有 Python，`raw` 模块例外。

> 安全边界：后面的实验只在你自己搭建的实验网段里做。批量装包、改配置、建用户前先给虚拟机打快照；`--check` 不能替代备份。

## 2. 原理：无代理、推模式与幂等

### 2.1 Ansible 的角色划分

- **控制节点（Control Node）**：你执行 `ansible`、`ansible-playbook` 的机器，负责解析代码、生成任务、通过 SSH 把模块送到托管节点执行、汇总结果。Python 环境里必须能运行 Ansible；Linux 控制节点最省心。
- **托管节点（Managed Node）**：被管理的服务器。**不需要常驻 Ansible 进程或 Agent**，只需要 SSH 可达、有可用的 Python。Windows 节点则通过 WinRM（需要 `pywinrm` 和相应 collection）。
- **模块（Module）**：真正干活的小程序，例如 `user`、`copy`、`package`。Ansible 执行任务时会把模块代码临时传到目标节点、用 Python 执行、取回 JSON 结果，然后清理临时文件。
- **任务（Task）**：调用哪个模块、传什么参数、是否满足条件。任务写在 Playbook 里，或者直接通过 ad-hoc 命令下发。
- **Inventory**：主机与组的清单，相当于“通讯录”。
- **Playbook**：一个或多个 Play 的 YAML 文件，描述期望状态；**Role** 是可复用的任务集；**Collection** 是模块、插件、Role 的打包发布格式。

一句话理解：**你写“期望的状态”，Ansible 把它推到目标机器上，并告诉你这次是否真的发生了改变。**

### 2.2 推模式与幂等

Ansible 是**推（Push）模式**：由控制节点主动连上托管节点执行任务，而不是节点自己定时向服务端拉取配置。对比：Puppet/Chef 是 Pull 模型，托管节点要装 Agent 并周期性上报；SaltStack 两者都支持。推模式的好处是上手快、无需常驻进程；代价是控制节点要有到所有节点的网络路径，规模特别大时要考虑分批、并发与任务编排。

**幂等（Idempotent）**是 Ansible 最重要的思想：同一个任务执行一次和执行十次，最终状态一致。比如：

- `user: name=deploy state=present` —— 没有就建，已存在就不动，不会因为再执行一次而报错。
- `package: name=nginx state=present` —— 已安装就跳过。
- `file: path=/opt/lab-app state=directory` —— 已存在且权限正确就不动。
- 但 `command: useradd deploy` 不是幂等的：第二次会报“用户已存在”。所以能用专用模块就别用 `command`/`shell`。

同一条命令第一次运行显示 `changed`（确实做了改动），第二次显示 `ok`（无需改动），这就是幂等；重复执行不断 `changed` 或报错，说明你的写法有问题。

### 2.3 整体执行流程

```text
control (ansible / ansible-playbook)
   │  读取 ansible.cfg → 加载 Inventory → 解析变量 → 生成任务
   │
   ├─SSH(22/tcp, 公钥认证)→ web01  ── 临时传模块/脚本 → /usr/bin/python3 执行 → 返回 JSON
   ├─SSH(22/tcp)──────────→ web02  （Ubuntu 24.04）→ 返回 JSON
   └─SSH(22/tcp)──────────→ db01   → 返回 JSON
   │
   └─ 控制节点汇总：ok / changed / skipped / unreachable / failed
```

## 3. 安装 ansible-core（Rocky 10 与 Ubuntu 24.04）

`ansible-core` 是精简内核，自带 `ansible`、`ansible-playbook`、`ansible-galaxy` 等命令和 `ansible.builtin.*` 模块；社区打包的 `ansible` 是一个“合集包”，额外带上大量 Collection（如 `community.general`）。做基础实验装 `ansible-core` 就够。

**Rocky Linux 10：**

```bash
sudo dnf install -y ansible-core
ansible --version
```

`ansible-core` 在 Rocky 10 的 AppStream 仓库中提供，不需要额外源。如果还想要社区合集，可启用 EPEL 后安装 `ansible`：

```bash
sudo dnf install -y epel-release
sudo dnf install -y ansible
```

**Ubuntu 24.04：**

```bash
sudo apt update
sudo apt install -y ansible-core
# 或者装社区合集版：
# sudo apt install -y ansible
ansible --version
```

说明：

- 命令名是 `ansible`，没有 `ansible-core` 这个可执行文件。`ansible --version` 会显示 `ansible [core 2.16.x]`（Ubuntu 24.04 仓库版本），Rocky 10 仓库同样是 2.16 系列，小版本以 `dnf info ansible-core` 为准。
- `ansible --version` 还会打印 `config file =`、`configured module search path`、`ansible python module location`，排查“配置没生效”时第一眼看这里。
- 不建议只用 `pip install ansible` 混装到系统 Python。要用较新版本，优先考虑 `pipx install ansible-core` 或虚拟环境，避免影响系统包管理。
- `ansible --version` 里出现 `ansible python module location = ...`，说明控制节点自己的 Python 可用。

## 4. SSH 基线：专用用户、密钥登录与提权

Ansible 只是“替你 SSH”，所以先把 SSH 手工调通，再去用 Ansible。**不要用 root 直接 SSH 做日常自动化**；建一个专用的 `ansible` 账户，只允许密钥登录，再通过 sudo 提权。

### 4.1 在三台托管节点上创建 ansible 用户

在 `web01`、`web02`、`db01` 上分别执行（Rocky 与 Ubuntu 相同）：

```bash
sudo useradd --create-home --shell /bin/bash ansible
sudo passwd -l ansible          # 锁定密码，禁止口令登录；密钥仍可登录
sudo install -d -m 0700 -o ansible -g ansible /home/ansible/.ssh
```

随后在**控制节点**生成专用密钥并分发公钥：

```bash
# 在 control 上以 ops 用户执行
ssh-keygen -t ed25519 -C "ops@control-lab" -f ~/.ssh/id_ed25519_ansible
# 按提示可给私钥设置口令；实验环境也可直接回车，但生产建议设口令并配合 ssh-agent
for ip in 192.168.10.11 192.168.10.12 192.168.10.13; do
  ssh-copy-id -i ~/.ssh/id_ed25519_ansible.pub ansible@$ip
done
```

`ssh-copy-id` 这一步需要输入一次 `ansible` 的密码（如果 `passwd -l` 已锁定，就先临时设置密码或在控制台用 root 把公钥写入 `/home/ansible/.ssh/authorized_keys`，再锁定）。也可以先在目标机上 `sudo passwd ansible` 设一个临时口令，完成公钥分发后再 `sudo passwd -l ansible`。

> 常见误区：`passwd -l` 锁定的是密码，不会影响公钥认证。若你在 `sshd_config` 里设了 `PubkeyAuthentication no`，密钥也无效，需要确认是 `yes`。

### 4.2 给 ansible 用户配置 sudo 提权

在托管节点上编辑 `/etc/sudoers.d/90-ansible`（用 `visudo -f` 校验）：

```bash
sudo visudo -f /etc/sudoers.d/90-ansible
```

写入：

```sudoers
ansible ALL=(ALL) NOPASSWD: ALL
```

保存后校验语法：

```bash
sudo visudo -cf /etc/sudoers.d/90-ansible
```

`NOPASSWD: ALL` 是“完全信任”的写法，适合实验；生产应按命令收敛，例如只允许无密码执行特定命令，其余仍需审批或只在受控主机上放开。无论哪种，sudoers 文件权限必须是 `0440`、属主 `root:root`（`visudo` 会保证）。

从控制节点测试：

```bash
ssh -i ~/.ssh/id_ed25519_ansible ansible@192.168.10.11 'id -un && sudo -n id -un'
```

预期输出：

```text
ansible
root
```

如果 `sudo -n` 报 `a password is required`，说明 sudoers 没生效或文件有语法错误，先解决它再继续。

### 4.3 主机指纹

第一次连接会提示 `The authenticity of host ... can't be established`。核实指纹来源可靠后输入 `yes`；或在控制节点上先用 `ssh-keyscan -t ed25519 192.168.10.11` 获取并核对指纹，再追加到 `~/.ssh/known_hosts`。**不要为了省事长期设置 `ANSIBLE_HOST_KEY_CHECKING=False`**，那会关闭中间人校验。

## 5. ansible.cfg：让命令知道默认怎么连

在 `control` 上创建实验目录：

```bash
mkdir -p ~/ansible-lab && cd ~/ansible-lab
```

编辑 `~/ansible-lab/ansible.cfg`：

```ini
[defaults]
inventory = ./inventory.ini
remote_user = ansible
private_key_file = ~/.ssh/id_ed25519_ansible
host_key_checking = True
interpreter_python = auto_silent
forks = 10
retry_files_enabled = False
stdout_callback = default

[privilege_escalation]
become = True
become_method = sudo
become_user = root
become_ask_pass = False
```

逐项解释：

| 配置项 | 作用 |
| --- | --- |
| `inventory` | 默认 Inventory 文件，写相对路径时相对于 `ansible.cfg` 所在目录（当前工作目录运行） |
| `remote_user` | SSH 登录用户，等价于命令行的 `-u` |
| `private_key_file` | 默认私钥路径 |
| `host_key_checking` | 是否校验 ssh 主机指纹，安全默认应为 True |
| `interpreter_python` | 目标机 Python 解释器发现策略；`auto_silent` 自动找常见的 `/usr/bin/python3`，找不到时静默回退，不打印发现过程 |
| `forks` | 并发主机数，实验 10 够用；生产要结合控制节点性能与网络 |
| `retry_files_enabled` | 失败时是否生成 `.retry` 文件；关掉可减少目录污染 |
| `[privilege_escalation]` 下的 `become*` | 默认以 sudo 提权到 root；`become_ask_pass=False` 对应 NOPASSWD |

**配置优先级（从高到低）**：环境变量 `ANSIBLE_CONFIG` 指定的文件 → 当前目录的 `ansible.cfg` → 用户主目录 `~/.ansible.cfg` → `/etc/ansible/ansible.cfg`。查看当前实际生效的配置：

```bash
ansible --version | grep -E 'config file|ansible python'
ansible-config dump --only-changed
```

> 注意：`ansible.cfg` 是按**运行命令时的工作目录**找的。你在 `~` 下执行 `ansible`，却把 `ansible.cfg` 放在 `~/ansible-lab`，它就不会生效。养成 `cd ~/ansible-lab` 再执行的习惯。

## 6. Inventory：主机、组、父子组与变量

Inventory 就是“哪些机器、怎么连、归哪个组、带什么变量”。Ansible 支持 INI 和 YAML 两种常用格式，官方还支持动态 Inventory 插件（从云平台或 CMDB 拉取主机）。本文用静态文件。

### 6.1 INI 版 Inventory

`~/ansible-lab/inventory.ini`：

```ini
# 未分组的兜底变量可以写在 all 里；这里直接在主机行内给出连接地址
[lab-web]
web01 ansible_host=192.168.10.11
web02 ansible_host=192.168.10.12

[lab-db]
db01 ansible_host=192.168.10.13

# 父组：lab 组包含 lab-web 和 lab-db 两个子组
[lab:children]
lab-web
lab-db

# 如果还有只读或其它用途的组，可以继续追加
```

语法要点：

- `[组名]` 开始一组主机；每行 `主机名 [变量=值 ...]`。主机名是 Ansible 里的 `inventory_hostname`，应保持唯一；`ansible_host` 是真实 IP 或域名。
- 组名允许字母、数字、下划线、连字符；本文的 `lab-web`、`lab-db` 带连字符，可以正常使用，注意不要与主机名混淆。
- `[父组:children]` 声明子组；父组的变量会传给子组，子组变量会传给主机。
- `[all:vars]` 和 `[组名:vars]` 可写组变量，例如：

```ini
[lab-web:vars]
http_port=8080
```

- 主机范围写法（可选）：`web[01:03] ansible_host=192.168.10.1[1:3]` 表示 web01~web03 对应 `.11`~`.13`。范围写错容易连到别的主机，初学阶段建议逐行写清楚。

### 6.2 YAML 版 Inventory

同内容也可以写成 `inventory.yml`：

```yaml
all:
  children:
    lab-web:
      hosts:
        web01:
          ansible_host: 192.168.10.11
        web02:
          ansible_host: 192.168.10.12
      vars:
        http_port: 8080
    lab-db:
      hosts:
        db01:
          ansible_host: 192.168.10.13
    lab:
      children:
        lab-web:
        lab-db:
```

在 `ansible.cfg` 里把 `inventory = ./inventory.ini` 改成 `./inventory.yml` 即可切换，或者命令行 `-i inventory.yml` 显式指定。两种格式不必同时存在。

### 6.3 变量文件：group_vars 与 host_vars

除了写在 Inventory 里，更推荐把变量放在与 Inventory **同级目录**的 `group_vars/`、`host_vars/` 下。目录名对应组名/主机名，文件可以是 `.yml`、`.yaml`、`.json`，没有后缀的文件也行：

```text
~/ansible-lab/
├── ansible.cfg
├── inventory.ini
├── group_vars/
│   ├── all.yml
│   ├── lab.yml
│   └── lab-web.yml
└── host_vars/
    └── web01.yml
```

`group_vars/all.yml`：

```yaml
env_name: lab
lab_domain: example.com
```

`group_vars/lab.yml`（父组）：

```yaml
ntp_server: 192.168.10.1
```

`group_vars/lab-web.yml`（子组，覆盖父组同名变量）：

```yaml
http_port: 8080
app_user: deploy
```

`host_vars/web01.yml`（只对 web01 生效，优先级最高）：

```yaml
http_port: 8081
```

变量优先级（由低到高，简化版）：`all` 组变量 → 父组变量 → 子组变量 → 主机变量 → Play 的 `vars` → Play 的 `vars_files` → 角色默认变量被更早覆盖、角色 `vars` 较高 → 任务级变量 → `set_fact`/`register` → 命令行 `-e`（最高）。本阶段记住“**越具体越优先，`-e` 最高**”即可，下一篇会系统展开。

> 目录优先级：与 Inventory 同级的 `group_vars/` 和与 Playbook 同级的 `group_vars/` 同时存在时，**Playbook 目录下的优先级更高**。本项目里两者是同一个目录，不会冲突。

### 6.4 主机模式（Host Pattern）

ad-hoc 命令和 Playbook 的 `hosts` 都用主机模式选主机：

| 写法 | 含义 |
| --- | --- |
| `all` 或 `*` | 所有主机 |
| `lab-web` | 属于 lab-web 组的主机 |
| `lab` | 属于 lab 父组的主机（含 lab-web 与 lab-db 的子组成员） |
| `web*` | 主机名匹配通配符，如 web01、web02 |
| `~web[0-9]+` | 正则匹配主机名 |
| `lab-web:&lab` | 同时属于两个组的交集 |
| `all:!lab-db` | 所有主机中排除 lab-db |
| `lab-web:!web02` | lab-web 组中排除 web02 |

命令行常用选项：`--limit web01` 只对某台主机执行；`-i inventory.ini` 指定 Inventory；`--list-hosts` 预览选中的主机。验证 Inventory：

```bash
ansible-inventory --graph
ansible-inventory --list
ansible lab-web --list-hosts
```

预期 `--graph` 类似：

```text
@all:
  |--@lab:
  |  |--@lab-db:
  |  |  |--db01
  |  |--@lab-web:
  |  |  |--web01
  |  |  |--web02
  |--@ungrouped:
```

**每次改完 Inventory 或变量，先 `ansible-inventory --graph` / `--host web01` 确认解析结果**，比在报错后猜要快得多。

## 7. ad-hoc 命令：不写文件也能批量执行

ad-hoc 适合一次性操作：测连通性、查事实、临时改个状态、验证模块参数。语法：

```bash
ansible <主机模式> -m <模块名> -a "<模块参数>" [选项]
```

最常用的选项：

| 选项 | 含义 |
| --- | --- |
| `-m <模块>` / `--module-name` | 指定模块，默认是 `command`（不写 `-m` 时等效于跑命令，但不经过 shell） |
| `-a "<参数>"` / `--args` | 传给模块的参数，字符串形式，多个参数用空格分隔 |
| `-b` / `--become` | 提权执行（sudo） |
| `-K` / `--ask-become-pass` | 提示输入 sudo 密码 |
| `-u <用户>` / `-k` | 登录用户 / 提示输入 SSH 密码 |
| `-i <文件>` | 指定 Inventory |
| `-l <模式>` / `--limit` | 进一步限定主机 |
| `-f <N>` | 并发数 |
| `-v`、`-vv`、`-vvv`、`-vvvv` | 逐级详细输出，`-vvv` 能看到 SSH 连接过程，`-vvvv` 用于看模块交互 |
| `--check` | 检查模式（演练） |
| `--diff` | 显示文件改动的差异 |
| `-e 'k=v'` / `-e @vars.yml` | 额外变量，优先级最高 |

### 7.1 先测通：ping 与 setup

```bash
cd ~/ansible-lab
ansible lab -m ping
```

预期：

```text
web01 | SUCCESS => { "changed": false, "ping": "pong" }
web02 | SUCCESS => { "changed": false, "ping": "pong" }
db01  | SUCCESS => { "changed": false, "ping": "pong" }
```

`ping` 模块**不是 ICMP ping**，它走 SSH + Python，返回 `pong` 说明登录、提权配置和 Python 都正常；显示顺序可能因并发而不同。

查看事实（facts）：

```bash
ansible lab-web -m setup
ansible lab-web -m setup -a 'filter=ansible_distribution*'
```

预期能拿到 `ansible_distribution`（`Rocky` / `Ubuntu`）、`ansible_distribution_major_version`、`ansible_os_family`（`RedHat` / `Debian`）、`ansible_facts['python']['version']['info']` 或 `ansible_python.version.major`、`ansible_facts['processor_vcpus']` 等。`setup` 的完整输出很大，实验时用 `filter=` 只看需要的键。

### 7.2 command 与 shell：最容易踩坑的一对

```bash
# 1) command：直接执行程序，不经过 shell
ansible lab-web -m command -a "hostname"
ansible lab-web -m command -a "uptime"

# 2) 需要管道、重定向、通配符、环境变量展开 → shell
ansible lab-web -m shell -a "ps -ef | grep nginx | grep -v grep"
ansible lab-web -m shell -a "echo hello > /tmp/hello.txt"

# 3) command 写同样内容会失败：找不到 > 这个参数/符号，没有 shell 解释
```

两者区别：

| 对比项 | `command`（默认模块） | `shell` |
| --- | --- | --- |
| 是否经过 `/bin/sh` | 否，直接 `exec` | 是，拼成一条命令交给 shell |
| 管道 `|`、重定向 `>`、`&&`、`$HOME`、通配符 | 不支持 | 支持 |
| 安全性 | 较好，参数不经过 shell 解析 | 参数来自变量时可能被 shell 注入 |
| 幂等性 | 都不是幂等的，除非加 `creates`/`removes` | 同左，且更依赖你写的逻辑 |
| 建议 | 启动命令、查询等首选 | 仅当必须用 shell 特性时再用 |

使用 `creates`/`removes` 让 command/shell 也具备“检查后执行”的能力：

```bash
ansible lab-web -b -m command -a "useradd -m -s /bin/bash deploy creates=/home/deploy"
```

`creates=/home/deploy` 表示该路径已存在时跳过；重复执行第二次显示 `SUCCESS => "changed": false, "skipped": true`。`removes` 则相反：路径不存在时跳过。在 Playbook 中，`command`/`shell` 的参数可以写成 `args:`，并配合 `when` 和 `register` 做判断（下一篇会讲）。

> 模块名建议用 FQCN（完全限定集合名）如 `ansible.builtin.copy`，避免与其他集合里的同名模块冲突。ad-hoc 里只写短名也通常能自动解析到 `ansible.builtin`。

### 7.3 连接与提权的临时用法

```bash
# 临时用另一套用户名/密码登录（不写进 cfg）
ansible lab-web -u ops -k -m ping

# 临时提权，且 sudo 需要输入密码
ansible lab-web -b -K -m user -a "name=tempuser state=present"

# 只看某一台
ansible lab-web --limit web02 -m ping

# 临时设置变量
ansible lab-web -e 'greeting=hello' -m debug -a "var=greeting"
```

`-K` 是“become 密码”，`-k` 是“SSH 登录密码”，不要混淆。

## 8. 高频模块逐个讲

下面每个模块都给出可以用在本实验环境里的命令与**预期行为**。请务必亲手运行并观察输出。

### 8.1 ping —— 连通性

见 7.1。它只验证“SSH 能登录、Python 能跑模块”，不验证业务端口、不验证 DNS、不验证 sudo（除非加 `-b`）。

### 8.2 command / shell —— 执行命令

见 7.2。记住三点：能不用就不用；必须用时加 `creates`/`removes`；变量不要直接拼进 `shell`，在 Playbook 中用 `quote` 过滤器转义。

### 8.3 copy —— 复制文件或写内容

```bash
ansible lab-web -b -m copy -a "content='hello from ansible' dest=/tmp/ansible-hello.txt mode=0644"

# 从控制节点复制一个本地文件
echo "app settings" > ~/ansible-lab/app.conf
ansible lab-web -b -m copy -a "src=~/ansible-lab/app.conf dest=/etc/lab-app.conf owner=root group=root mode=0644 backup=yes"
```

参数要点：

- `src` 在**控制节点**上查找；`dest` 在托管节点上。`src` 是目录时默认递归复制目录本身；结尾带 `/` 会把目录**内容**复制到目标目录内，容易搞错，建议明确写目录名。目录递归复制时 `mode`、`owner` 不会自动应用到目录内所有文件（新版本有 `directory_mode`，行为随版本变化），复杂场景用 `copy` + `file: state=directory recurse=yes`。
- `content` 与 `src` 二选一；`content` 适合写短内容。
- `mode=0644` 要写成带前导零的字符串，避免被当成八进制/十进制歧义；也可写 `mode: u=rw,g=r,o=r`。
- `backup=yes` 覆盖前先备份，原文件备份名为 `文件.时间戳`，便于回滚。
- `validate` 可在替换前校验配置，例如 `validate='sshd -t -f %s'`（`%s` 是临时文件路径）。
- 变更后返回 `changed: true`，内容相同则 `changed: false`。可以运行两次观察。

### 8.4 file —— 管理文件、目录、链接的属性

```bash
# 建目录（递归创建，并设属主/权限）
ansible lab-web -b -m file -a "path=/opt/lab-app state=directory owner=root group=root mode=0755"

# 建空文件（已存在则只更新属性，不改内容）
ansible lab-web -m file -a "path=/opt/lab-app/.keep state=touch"

# 建符号链接
ansible lab-web -b -m file -a "src=/opt/lab-app dest=/srv/lab-app-link state=link"

# 删除文件/目录（危险操作，先确认）
ansible web02 -b -m file -a "path=/opt/lab-app-demo state=absent"
```

`state` 取值：`directory`、`file`（默认，文件不存在会报错）、`touch`、`link`、`hard`、`absent`。`recurse=yes` 配合 `state=directory` 可递归修正权限；对 SELinux 开启的系统可用 `setype=httpd_sys_content_t` 设置上下文。**`state=absent` 会真删**，在批量模式下先用 `--check --diff` 和 `--limit` 小范围验证。

### 8.5 lineinfile —— 精确改一行

```bash
# 确保 /etc/hosts 里有这条解析
ansible lab-web -b -m lineinfile -a "path=/etc/hosts line='192.168.10.11 web01.lab.example.com web01' state=present"

# 用正则替换一行，而不是简单追加
ansible lab-web -b -m lineinfile -a "path=/etc/ssh/sshd_config regexp='^#?PermitRootLogin' line='PermitRootLogin prohibit-password'"
```

要点：

- 默认只替换**最后一个**匹配 `regexp` 的行，且如果 `regexp` 不匹配但 `line` 已存在则不做任何事；`state=absent` 删除匹配行。
- `insertafter=EOF`（默认）追加到末尾；`insertbefore=BOF` 插到开头；也可以写 `'^# Match'` 这类锚点正则。
- `backrefs=yes` 时，`regexp` 不匹配则不做修改，避免在文件缺少该配置时胡乱追加；配合 `validate` 更稳妥。
- 修改 `sshd_config` 后务必 `ansible lab-web -b -m service -a "name=sshd state=reloaded"`，并先另开一个终端保持登录，确认还能登录再关掉旧会话。
- 更结构化的配置优先用 `template` 或 `ini_file`/`blockinfile`，`lineinfile` 适合少量、稳定的行。

### 8.6 template —— 用 Jinja2 渲染配置

```bash
mkdir -p ~/ansible-lab/templates
cat > ~/ansible-lab/templates/hello.j2 <<'EOF'
# 由 Ansible 管理，请勿手工修改
host={{ inventory_hostname }}
os={{ ansible_facts['distribution'] }} {{ ansible_facts['distribution_version'] }}
port={{ http_port | default(80) }}
EOF
ansible lab-web -b -m template -a "src=~/ansible-lab/templates/hello.j2 dest=/etc/hello.conf owner=root group=root mode=0644 backup=yes"
ansible web01 -b -m command -a "cat /etc/hello.conf"
```

在 ad-hoc 里变量来源可以是 Inventory/group_vars，也可以用 `-e 'http_port=8081'`。`template` 会展开 `{{ }}` 和 `{% %}`；`copy` 不会，`copy` 把文件原样拷过去。模板语法、过滤器和 notify 在下一篇展开。

### 8.7 package / dnf / apt —— 装软件包

```bash
# 通用写法：由 package 自动调用目标系统的包管理器
ansible lab-web -b -m package -a "name=nginx state=present"

# 显式使用各自的原生模块
ansible web01 -b -m ansible.builtin.dnf -a "name=nginx state=present"
ansible web02 -b -m ansible.builtin.apt -a "name=nginx state=present cache_valid_time=3600"

# 删除
ansible lab-web -b -m package -a "name=nginx state=absent"
```

| 发行版 | 包管理器 | Ansible 模块 | 备注 |
| --- | --- | --- | --- |
| Rocky Linux 10 | DNF5 | `ansible.builtin.dnf`（或 `package` 自动识别） | 软件包叫 `nginx`，服务名 `nginx` |
| Ubuntu 24.04 | APT | `ansible.builtin.apt`（或 `package`） | 软件包也叫 `nginx`，服务名 `nginx` |

**Rocky 10 的特别提示**：Rocky 10 使用 DNF5，而 `ansible-core 2.16` 的 `dnf`/`package` 模块依赖目标机上的 Python 绑定才能工作。如果执行时报 `Could not import the libdnf5 python module` 或 `python3-dnf` 缺失之类的错误，可选做法（按优先级）：

1. 在 Rocky 托管节点上安装绑定：`sudo dnf install -y python3-libdnf5`（包名以 `dnf list 'python3-*dnf*'` 实际结果为准），然后重试。
2. 升级到支持 DNF5 的较新 `ansible-core`（通过单独的虚拟环境/pipx 安装，别破坏系统包）。
3. 临时用 `command`/`shell` 调用 `dnf -y install nginx creates=<软件包安装的标志文件>` 兜底；标志路径随包而异，可用 `rpm -ql nginx | head` 查，不如前两种稳。

Ubuntu 新装系统 APT 本地索引可能是空的，`package` 可能提示找不到候选版本，先更新缓存：

```bash
ansible web02 -b -m ansible.builtin.apt -a "update_cache=yes"
```

`state=present` 表示已安装即可（不会升级），`state=latest` 会升级到最新版，生产上批量升级要谨慎。

### 8.8 service / systemd —— 管服务

```bash
ansible lab-web -b -m service -a "name=nginx state=started enabled=yes"
ansible lab-web -b -m service -a "name=nginx state=restarted"
ansible lab-web -b -m ansible.builtin.systemd_service -a "name=nginx state=reloaded"
ansible lab-web -b -m command -a "systemctl is-active nginx"
```

- `service` 是通用模块，会自动适配 systemd；`systemd_service`（也写作 `systemd`）是 systemd 专用模块，支持 `daemon_reload=yes`、`scope=user|system`、`masked` 等。
- `state`：`started`、`stopped`、`restarted`、`reloaded`；`enabled=yes` 设置开机自启。只改变 `enabled` 状态用 `enabled=yes state=unchanged`。
- **不要每次都用 `restarted`**：那会无条件重启服务、破坏幂等。配置变更后由 handler 触发重载才是正确姿势（下一篇讲）。
- 改了 unit 文件后需要 `daemon_reload=yes`。

### 8.9 user 与 group —— 账号管理

```bash
ansible lab-web -b -m group -a "name=deploy gid=1500 state=present"
ansible lab-web -b -m user -a "name=deploy uid=1500 group=deploy groups=wheel append=yes shell=/bin/bash create_home=yes state=present comment='Deployment account'"
```

- `group` 模块建组；`user` 模块建用户。`group=` 指定主组，`groups=` 指定附加组，**`append=yes` 很关键**：不写 `append` 时默认会把用户的附加组整体替换成 `groups=` 列表里的那些，可能把用户从原有组里踢出去。
- Rocky 的管理员组是 `wheel`，Ubuntu 是 `sudo`；写通用 Playbook 时要用变量区分，不能写死。
- `password` 参数要传加密后的哈希（如 `openssl passwd -6` 或 `password_hash` 过滤器），不要发明文；创建后不设置密码就是锁定/无密码状态，需要密钥登录或后续 `passwd`。
- `state=absent` 删用户，`remove=yes` 才会连家目录一起删——又一个危险开关，批量使用前务必加 `--limit` 和 `--check`。
- `system=yes` 建系统账户；`shell=/sbin/nologin` 禁止交互登录；`expires=` 设置过期时间。

### 8.10 setup / facts —— 采集目标机信息

`ansible lab-web -m setup` 返回的就是 facts，可在任务中直接引用 `ansible_facts['...']` 或旧式 `ansible_...` 变量。常用键：

| 键 | 含义 | 示例 |
| --- | --- | --- |
| `ansible_facts['distribution']` | 发行版 | `Rocky`、`Ubuntu` |
| `ansible_facts['distribution_major_version']` | 主版本号 | `10`、`24` |
| `ansible_facts['os_family']` | 发行版系 | `RedHat`、`Debian` |
| `ansible_facts['hostname']`、`ansible_facts['fqdn']` | 主机名 | — |
| `ansible_facts['all_ipv4_addresses']` | IPv4 地址列表 | — |
| `ansible_facts['memtotal_mb']`、`ansible_facts['processor_vcpus']` | 内存、CPU 核数 | — |
| `ansible_facts['mounts']` | 挂载点列表 | 查磁盘容量用 |

要点：

- `gather_facts: yes` 是 Playbook 的默认行为，ad-hoc 的 `setup` 等价于手动采集。事实是执行开始前采集的，之后手工改主机名不会自动更新，可 `-m setup -a "filter=ansible_hostname"` 重新采集或 `meta: refresh_inventory`。
- `ansible web01 -m setup -a 'filter=ansible_memtotal_mb'` 只取所需事实，减少输出。
- 条件判断里常写 `when: ansible_facts['os_family'] == 'Debian'`。某台机器缺少 facts（如 `gather_facts: no` 且未显式采集）时，引用会报 undefined，需要 `default()` 兜底或 `setup` 任务。

## 9. 让输出会说话：结果颜色、check 模式与 verbose

执行结果显示的颜色与状态：

| 状态 | 颜色（默认） | 含义 |
| --- | --- | --- |
| `ok` | 绿色 | 任务执行了，但系统状态已符合期望，没有改动 |
| `changed` | 黄色/琥珀色 | 任务实际做了改动（建了文件、装了包、重启了服务…） |
| `skipped` | 青色 | 条件 `when` 不满足或 `creates` 命中，被跳过 |
| `failed`（FAILED） | 红色 | 任务执行失败，Play 中该主机后续任务停止 |
| `unreachable`（UNREACHABLE） | 红色 | SSH 连不上、认证失败、超时，任务没执行 |
| `fatal` | 红色 | 与 failed 类似，常伴随错误信息 |
| `warning` | 紫色/黄色警告 | 例如模块参数已弃用 |

颜色可关闭/调整（`ANSIBLE_FORCE_COLOR`、`ANSIBLE_NOCOLOR`、`[colors]` 段），日志重定向时颜色一般自动消失。**判断成功与否看状态词，不要只看颜色**。

### 9.1 Check mode：演练而不落地

```bash
ansible lab-web -b -m package -a "name=nginx state=present" --check
ansible lab-web -b -m file -a "path=/opt/lab-app state=directory mode=0755" --check --diff
```

- `--check` 只报告“会发生什么”，不实际修改；输出中的黄色表示“**将会**改变”。
- 并非所有模块都完美支持 check 模式。`command`、`shell` 在 check 模式下默认**不执行**，直接 `skipped`；`template`/`copy` 有内容比对，check 时能判断是否变化。
- `--diff` 对 `copy`、`template`、`lineinfile` 等文件类模块会展示改动内容，非常适合评审配置变更。
- check 模式不能取代备份：它不验证“真实执行时会不会因为依赖顺序失败”，例如包在 check 模式下显示会安装，但真装时可能因网络失败。

### 9.2 Verbose：出问题再看细节

| 级别 | 能看到什么 |
| --- | --- |
| `-v` | 每个任务的结果与部分变量 |
| `-vv` | 加上任务执行路径、模块参数 |
| `-vvv` | 加上 SSH 连接、sftp 传输、tmp 目录等细节 |
| `-vvvv` | 模块返回的全部 JSON、连接插件调试信息 |
| `-vvvvv` | 更底层的连接调试（一般不需要） |
| `-vvvvvv` | 无差别输出，用于极端排查 |

排障顺序建议：`-v` 看哪个任务失败 → `-vvv` 看是不是连不上或权限问题 → `-vvvv` 看模块返回的完整报错。`ansible-config dump --only-changed` 用来确认配置。

## 10. 小实验：给 lab-web 批量建用户、目录、装 nginx

目标：两台不同发行版的主机（`web01` Rocky 10、`web02` Ubuntu 24.04）做到同样的事：

1. 建系统组与用户 `deploy`（`shell=/bin/bash`，UID/GID 1500）；
2. 建应用目录 `/opt/lab-app`，属主 `deploy`、权限 `0755`；
3. 装 nginx、开机自启、处于运行状态；
4. 确认 nginx 的站点根目录：Rocky 默认 `/usr/share/nginx/html`，Ubuntu 默认 `/var/www/html`；
5. 用变量区分两发行版差异，而不是写两条命令。

### 10.1 准备变量文件

`~/ansible-lab/group_vars/lab-web.yml`：

```yaml
app_user: deploy
app_uid: 1500
app_group: deploy
app_gid: 1500
app_dir: /opt/lab-app
http_port: 8080
# 用事实区分发行版：Debian 系用 www-data 和 /var/www/html，RedHat 系用 nginx 和 /usr/share/nginx/html
nginx_user: "{{ 'www-data' if ansible_facts['os_family'] == 'Debian' else 'nginx' }}"
nginx_root: "{{ '/var/www/html' if ansible_facts['os_family'] == 'Debian' else '/usr/share/nginx/html' }}"
```

`~/ansible-lab/group_vars/all.yml` 可放公共变量（如 `lab_domain: example.com`）。先核对事实与变量：

```bash
ansible lab-web -m setup -a 'filter=ansible_distribution*'
ansible lab-web -m debug -a "var=nginx_root"
ansible web01 -m debug -a "msg={{ nginx_user }}"
```

预期 `web01` 打印 `nginx`，`web02` 打印 `www-data`。如果 `debug` 报变量未定义，检查 `ansible.cfg` 的 inventory 路径和 `group_vars` 位置。

### 10.2 用 ad-hoc 分步完成

```bash
cd ~/ansible-lab

# 1) 建组、建用户（也可以先建用户，主组会自动处理，这里显式建组更清楚）
ansible lab-web -b -m group -a "name={{ app_group }} gid={{ app_gid }} state=present"
ansible lab-web -b -m user -a "name={{ app_user }} uid={{ app_uid }} group={{ app_group }} shell=/bin/bash create_home=yes state=present comment='Lab deploy account'"

# 2) 建目录并设属主
ansible lab-web -b -m file -a "path={{ app_dir }} state=directory owner={{ app_user }} group={{ app_group }} mode=0755"

# 3) 装 nginx（Ubuntu 先刷新缓存）
ansible web02 -b -m ansible.builtin.apt -a "update_cache=yes"
ansible lab-web -b -m package -a "name=nginx state=present"

# 4) 启动并设置开机自启
ansible lab-web -b -m service -a "name=nginx state=started enabled=yes"

# 5) 验证（下面两条应分别输出 nginx 与 www-data）
ansible lab-web -m shell -a "ps -o user= -C nginx | sort -u | head -n1"
ansible web01 -m command -a "ls -ld /usr/share/nginx/html"
ansible web02 -m command -a "ls -ld /var/www/html"
```

ad-hoc 里 `-a` 中的 `{{ }}` 由 Ansible 在控制节点渲染，能直接引用变量；若 `-a` 里出现 shell 元字符（`|`、`>`、空格），务必用单引号包住整个参数或改用 `-m shell -a '...'` 的双层引号写法，避免被本机 shell 先解释。

**再做一次，观察幂等**：重复执行第 1、2、4 步，应看到 `changed: false`（绿色）。`package` 第二次也应 `ok`。若反复 `changed`，检查是不是变量在变（如随机密码）、模块参数没对齐（属主/权限写错导致每次都被纠正）。

### 10.3 `--check` 预演与 `--diff` 审阅

```bash
# 预演：再建一个新目录，应该显示“将会 changed”
ansible lab-web -b -m file -a "path={{ app_dir }}/logs state=directory owner={{ app_user }} mode=0755" --check --diff

# 真实执行
ansible lab-web -b -m file -a "path={{ app_dir }}/logs state=directory owner={{ app_user }} mode=0755"

# 再预演：应显示 ok
ansible lab-web -b -m file -a "path={{ app_dir }}/logs state=directory owner={{ app_user }} mode=0755" --check --diff
```

### 10.4 验证与回滚

```bash
# 验证
ansible lab-web -m command -a "id {{ app_user }}"
ansible lab-web -m command -a "stat -c '%U %G %a %n' {{ app_dir }} {{ app_dir }}/logs"
ansible lab-web -b -m command -a "systemctl is-active nginx"
ansible lab-web -b -m command -a "systemctl is-enabled nginx"

# 回滚（只回滚本次实验新建的内容；--limit 先小范围验证）
ansible lab-web -b -m service -a "name=nginx state=stopped enabled=no"
ansible lab-web -b -m package -a "name=nginx state=absent"
ansible lab-web -b -m file -a "path={{ app_dir }} state=absent"
ansible lab-web -b -m user -a "name={{ app_user }} state=absent remove=yes"
ansible lab-web -b -m group -a "name={{ app_group }} state=absent"
```

回滚前确认 `/opt/lab-app` 里没有别的业务数据（这是实验专用目录）。删除用户用 `remove=yes` 会带走家目录，先确认该用户是从本次实验建立的。更稳妥的回滚是**恢复建实验前的虚拟机快照**。

## 11. 从 ad-hoc 走向 Playbook

ad-hoc 一条条敲无法复用、无法版本管理、也无法自动通知服务重载。把上面的步骤写进文件就是 Playbook。先感受一下最小的例子 `~/ansible-lab/first-playbook.yml`：

```yaml
---
- name: 准备 lab-web
  hosts: lab-web
  become: true

  tasks:
    - name: 确保 deploy 组存在
      ansible.builtin.group:
        name: "{{ app_group }}"
        gid: "{{ app_gid }}"
        state: present

    - name: 确保 deploy 用户存在
      ansible.builtin.user:
        name: "{{ app_user }}"
        uid: "{{ app_uid }}"
        group: "{{ app_group }}"
        shell: /bin/bash
        create_home: true
        state: present

    - name: 确保应用目录存在
      ansible.builtin.file:
        path: "{{ app_dir }}"
        state: directory
        owner: "{{ app_user }}"
        group: "{{ app_group }}"
        mode: "0755"

    - name: 确保 nginx 已安装
      ansible.builtin.package:
        name: nginx
        state: present

    - name: 确保 nginx 运行并开机自启
      ansible.builtin.service:
        name: nginx
        state: started
        enabled: true
```

执行：

```bash
ansible-playbook first-playbook.yml --check --diff   # 先演练
ansible-playbook first-playbook.yml                  # 再执行
ansible-playbook first-playbook.yml                  # 再执行一遍：理想结果是 PLAY RECAP 中 changed=0
```

`PLAY RECAP` 里的 `changed=`、`ok=`、`failed=`、`skipped=`、`unreachable=` 是判断一次运行是否符合预期的核心指标。Playbook 的语法、handler、模板、角色化会在下一篇讲透。

## 12. 排障表：新手 90% 的问题都在这里

| 现象/报错 | 常见原因 | 排查与解决 |
| --- | --- | --- |
| `UNREACHABLE! ... Failed to connect to the host via ssh: Permission denied (publickey)` | 公钥没有装到目标用户；`remote_user` 不对；私钥没设 `private_key_file` | 先手工 `ssh -i ~/.ssh/id_ed25519_ansible ansible@IP` 复现；检查目标 `/home/ansible/.ssh/authorized_keys` 权限 `600`、`.ssh` 目录 `700`、属主为 `ansible`；在 `ansible.cfg` 里检查用户名和密钥路径 |
| `Permission denied` 但手工 SSH 可以 | 用的是 root 或 ops 的密钥，而 `remote_user=ansible` | `ansible lab-web -m ping -vvvv` 看实际用的用户名和密钥；`ssh-add -l` 检查 agent 中是否有别的密钥干扰 |
| `Host key verification failed` / 一直问 yes/no | 主机指纹不在 `known_hosts`，或主机重装后指纹变了 | 核实新指纹后用 `ssh-keygen -R IP` 移除旧条目并 `ssh-keyscan -t ed25519 IP >> ~/.ssh/known_hosts`；确认来源可信再接受 |
| `sudo: a password is required` / `Missing sudo password` | `become_ask_pass=False` 但 sudoers 没有 NOPASSWD；sudoers 文件有语法错误；用户名不匹配 | 目标机 `sudo -l -U ansible` 查看权限；`sudo visudo -cf` 检查；临时用 `-K` 输入密码验证 |
| `sudo: sorry, you must have a tty` / `requiretty` | 旧的 sudoers 配置要求 tty | 现代 sudo 默认无此限制；若被显式加入，需管理员评估后移除以允许自动化 |
| `MODULE FAILURE ... /usr/bin/python: not found` 或 `python interpreter` 报错 | 目标机 Python 不在默认路径，或 `ansible_python_interpreter` 指错 | `-m setup -vvv` 看发现过程；显式 `-e 'ansible_python_interpreter=/usr/bin/python3'`；确认已装 `python3` |
| `Could not import the libdnf5 python module` / `python3-dnf` 缺失 | Rocky 10（DNF5）与 ansible-core 2.16 的兼容问题 | 目标机装 `python3-libdnf5`（按实际包名）；或升级 ansible-core；或临时 `command: dnf -y install ... creates=...` |
| `No candidate version found for nginx`（Ubuntu） | APT 索引为空/过期 | `ansible web02 -b -m apt -a "update_cache=yes"` 后重试；检查 `/etc/apt/sources.list.d/` |
| `Failed to import the required Python library (apt/dnf)` | 目标机缺少对应 Python 库 | 安装 `python3-apt`（Ubuntu）或 `python3-libdnf5`/`python3-dnf`（按系统），不要用 pip 装系统库 |
| 报 `Permission denied` 但 sudo 没问题（写 `/var/www` 或 `/usr/share/nginx/html` 失败） | SELinux 上下文不对或目录权限不对 | 看 `ls -Zd` 对比手工创建的文件；用 `file: setype=httpd_sys_content_t` 或 `semanage fcontext` + `restorecon -Rv`；`ausearch -m avc -ts recent` 查拒绝记录；临时 `setenforce 0` 仅用于确认，不要长期关闭 |
| nginx 启动失败但端口没被占用 | 配置语法错误 | `ansible lab-web -b -m shell -a "nginx -t"`；检查模板渲染后的配置；Rocky 上还看 `/var/log/nginx/error.log` 与 `journalctl -u nginx -n 50` |
| 修改了 sshd 配置后新连接被拒 | `lineinfile` 改错行或配置语法错误 | 保持旧会话不退出，`sshd -t` 校验；失败就恢复备份 `backup=yes` 生成的文件；确认允许当前账号登录的配置没被覆盖 |
| 每次运行都 `changed` | 任务不是幂等的（`command`/`shell` 未加 `creates`）；内容中包含时间戳/随机数；权限或属主写得不一致；模板变量在变 | 用 `--diff` 看改了什么；`-vvv` 看模块参数；改用专用模块；去掉动态时间戳；统一权限与属主 |
| Inventory 里主机没被选中 / 变量不生效 | 组名/主机名拼写；`ansible.cfg` 不在当前目录；`group_vars` 不在 Inventory 同级；YAML 缩进错 | `ansible-inventory --graph`、`ansible-inventory --host web01`、`ansible-config dump --only-changed`、`ansible -m debug -a "var=..."` |
| `ERROR! We were unable to read either as JSON nor YAML` | YAML 缩进/冒号后缺空格/用了 tab | 用 `ansible-playbook --syntax-check` 或 `python3 -c 'import yaml,sys; yaml.safe_load(open(sys.argv[1]))' 文件` 定位行号；YAML 一律用空格缩进 |
| 主机执行特别慢或卡住 | 某台主机 SSH 超时、DNS 反解慢、并发太高 | `-vvv` 看卡在哪台；`-f` 降低并发；检查 `/etc/ssh/sshd_config` 的 `UseDNS no`、`GSSAPIAuthentication no` |
| 结果顺序与 Inventory 不一致 | 默认并发执行，输出顺序不保证 | 属正常现象；需要严格顺序就分批或用 Play 的 `serial` 与 `strategy` |

## 13. 安全与运维最佳实践

1. **最小权限**：自动化用专用账号 + 密钥登录，禁用密码登录与 root 直接 SSH；sudo 权限按需收敛，`NOPASSWD: ALL` 只在受控实验或严格隔离的管理主机上使用。
2. **私钥就是钥匙**：`~/.ssh/id_ed25519_ansible` 权限 `600`，不要进 Git、不要贴聊天记录；生产建议给私钥加口令并用 `ssh-agent`，或使用自动化平台的托管凭据。
3. **先小范围、再全量**：`--limit web01` → `--check --diff` → 单台真实执行 → 扩大范围。删除类任务（`state=absent`、`remove=yes`）尤其如此。
4. **版本管理**：把 `ansible.cfg`、Inventory、`group_vars/`、Playbook 放进 Git。但 `group_vars` 里的密码要用 Ansible Vault 或外部密钥系统管理（下一篇讲 Vault）。
5. **不要把“changed 很多”当成绩**：幂等运行应当 `changed=0` 或只有预期的变更；大量 `changed` 可能是重复劳动或配置漂移。
6. **配置变更要能回滚**：`backup=yes`、`validate=`、先打快照/备份，改服务前保留一个已登录会话。
7. **日志与审计**：保留 `ansible-playbook` 的输出（如 `tee logs/$(date +%F-%H%M).log`），关键变更记录谁在何时改了什么。
8. **事实驱动**：用 `ansible_facts['os_family']` 等事实区分发行版，而不是为每台机器写死主机名；但事实缺失时要有 `default` 兜底。

## 14. 过关清单与自测

**过关清单**（全部做到再进入下一篇）：

- [ ] `ansible lab -m ping` 三台均返回 pong。
- [ ] 能解释 `ping` 模块与 ICMP ping 的区别、`command` 与 `shell` 的区别。
- [ ] 能说明第一次 `changed`、第二次 `ok` 的原理，并举出一个“不幂等”的写法。
- [ ] 能用 INI 和 YAML 两种写法表达同一个 Inventory，并写出父子组关系。
- [ ] 能说出 `group_vars/all.yml`、`group_vars/lab-web.yml`、`host_vars/web01.yml` 同时定义 `http_port` 时谁生效。
- [ ] 能写出 `lab-web:!web02`、`lab-web:&lab`、`~web[0-9]+` 各选中谁。
- [ ] 完成第 10 节实验：两台主机都有 `deploy` 用户、`/opt/lab-app` 目录、nginx 运行中；重复执行关键步骤显示 `ok/changed: false`。
- [ ] 能用 `--check --diff` 预演一次目录创建并解释输出。
- [ ] 至少排查过一次真实报错（哪怕是拼写错误），能说清从 `-vvv` 输出里看到了什么。

**自测题**：

1. Ansible 为什么被称为“无代理”？托管节点上必须有什么？→ 它不装常驻 Agent，通过 SSH 推送临时模块执行；托管节点需要 SSH 可达和 Python（`raw` 例外）。
2. `ansible lab-web -b -m user -a "name=deploy state=absent remove=yes"` 这条命令有什么风险？怎样降低风险？→ 会删除用户及其家目录；先 `--limit`、`--check`，确认无业务文件，先备份。
3. 为什么 `ansible lab-web -m shell -a "echo hi > /tmp/x"` 第二次执行仍然是 `changed`？如何改？→ 每次都会写文件；改用 `copy: content=hi dest=/tmp/x` 或加判断。
4. `ansible.cfg` 放在 `~/ansible-lab/`，你在 `~` 下执行 `ansible all -m ping`，用的是哪个 Inventory？→ 不是 `~/ansible-lab/inventory.ini`；配置按当前工作目录查找，`~` 下找不到就会落到 `~/.ansible.cfg` 或 `/etc/ansible/ansible.cfg`。
5. 在 Rocky 10 上 `package` 模块报导入错误，你会怎么查？→ 看完整报错里的模块名/缺失绑定，`dnf list 'python3-*dnf*'` 确认包名，安装绑定或升级 ansible-core，临时用 `command` 兜底并加 `creates`。
6. `state=latest` 与 `state=present` 区别？→ 前者会升级到最新，后者只保证已安装，不主动升级。

下一篇：[02 · Ansible Playbook 进阶、Jinja2 与 Role 编排](02-Ansible-Playbook进阶、Jinja2与Role编排.md)，把本篇的 ad-hoc 步骤变成可复用、可测试、可审计的自动化代码。

