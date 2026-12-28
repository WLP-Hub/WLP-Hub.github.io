---
title: "Shell 编程基础与进阶自动化脚本"
description: "围绕「Shell 编程基础与进阶自动化脚本」展开。Shell 既是交互式命令解释器，也是 Linux 系统管理领域最直接高效的解释型自动化编程语言。文中按原理、核心要点、实操命令与配置、易错坑点及验证步骤组织，关键命令与配置可直接对照环境复用。"
pubDate: 2026-12-24
tags: ["Linux","Shell","Bash","自动化"]
---

> **标签** ｜ Linux · Shell · Bash · 自动化
>
> **摘要** ｜ 围绕「Shell 编程基础与进阶自动化脚本」展开。Shell 既是交互式命令解释器，也是 Linux 系统管理领域最直接高效的解释型自动化编程语言。文中按原理、核心要点、实操命令与配置、易错坑点及验证步骤组织，关键命令与配置可直接对照环境复用。

---

# Shell 编程基础与进阶自动化脚本

> 本文面向 Linux 与云原生运维、SRE 工程师，系统梳理「Shell 编程基础与进阶自动化脚本」的原理、关键概念与生产配置。文中保留可直接复用的命令、配置与报错信息，并给出易错坑点与验证步骤，适合对照环境逐项上机实践。

## 一、原理与核心概念

> **原理说明**
> Shell 既是**交互式命令解释器**，也是 Linux 系统管理领域最直接高效的**解释型自动化编程语言**。脚本本质上是把“验证成功的命令 + 流程控制 + 变量函数”按执行顺序组织成 `.sh` 文件，通过首行 **Shebang（`#!/bin/bash`）** 声明解释器逐行运行。

### 四种脚本执行方式与进程隔离原理

| 执行方式 | 是否需要 `x` 权限 | 是否启动子 Shell | 脚本内变量/cd 是否影响当前终端 | 典型适用场景 |
| :--- | :--- | :--- | :--- | :--- |
| `/bin/bash script.sh` | 否 | **是** | 否 | 最常用、最安全，调试/执行普通脚本 |
| `./script.sh`（或绝对路径） | **是** | **是**（按 Shebang） | 否 | 规范化的可执行工具、Cron 任务 |
| `source script.sh`（或 `. script.sh`） | 否 | **否**（当前进程） | **是** | 加载环境变量配置文件（如 `~/.bashrc`） |
| `exec ./script.sh` | 是 | **否**（替换当前进程） | 脚本结束当前会话退出 | 容器 Entrypoint、包装脚本 |

### 变量作用域与 Bash 登录加载链

```mermaid
flowchart TB
    A["登录式交互 Shell\n(SSH 登录 / su - user)"] --> B["/etc/profile"]
    B --> C["/etc/profile.d/*.sh"]
    B --> D["~/.bash_profile"]
    D --> E["~/.bashrc"]
    E --> F["/etc/bashrc"]
    G["非登录式 Shell\n(新开子终端 / bash script.sh)"] --> E
```

- **本地变量**（`var=val`）：仅当前 Shell 可见，子 Shell 不可继承。
- **全局环境变量**（`export var=val`）：当前 Shell 及**向下派生的子进程**可见，但子进程修改**绝不会反向影响父进程**。
- **函数局部变量**（`local var=val`）：仅限于**函数体内**生效，在函数外使用 `local` 会直接报错！

> **我的理解**
> Shell 编程的核心思想不是写复杂算法，而是做“**胶水与指挥官**”：把系统命令（`ss`/`df`/`awk`/`systemctl`）包进函数、加上幂等判断和日志记录、用 `trap` 兜底清理临时文件、用 `cron` 或流水线调度起来，让人工重复 100 次的动作变成 1 秒完成的确定性脚本。

## 二、核心要点

### 常用内置特殊变量与字符串处理

| 变量/语法 | 含义与作用 | 示例 / 注意事项 |
| :--- | :--- | :--- |
| `$0` | 当前执行的脚本名 | `Usage: $0 <arg1>` |
| `$1..$9` `${10}` | 第 n 个位置参数 | 第 10 个及以上必须加 `{}` |
| `$#` | 传入参数总个数 | `[ $# -ne 2 ] && exit 1` |
| `$?` | 上一条命令退出状态码 | `0` 成功，非 `0` 失败（`127` 命令未找到） |
| `$@` vs `$*` | 所有参数列表 | 加双引号时：`"$@"` **保持各自独立**，`"$*"` **合成单一字符串** |
| `$$` / `$!` | 当前脚本 PID / 最后一个后台进程 PID | 生成唯一临时锁文件 `/tmp/app.$$.lock` |
| `${#var}` | 获取字符串长度 | `echo ${#str}` |
| `${var:pos:len}` | 截取子串（0 起算） | `${var: -4}` 取最后 4 位（**`-` 前必有空格**） |
| `${var:-default}` | **为空/未定义则用默认值**（最常用！） | `PORT=${1:-8080}` |
| `${var:=default}` | 为空则赋默认值并使用 | 安全初始化配置变量 |
| `${var#pat}` / `##` | 从左侧删除最短/最长匹配前缀 | `${file##*/}` 等价 `basename` |
| `${var%pat}` / `%%` | 从右侧删除最短/最长匹配后缀 | `${file%.*}` 去扩展名 |
| `${var/old/new}` / `//` | 替换首个 / 全部匹配子串 | 无需启动 `sed` 进程，效率极高 |

### 运算符与测试表达式（`[ ]` vs `[[ ]]`）

- **整数算术运算**：`$(( a + b ))`（POSIX 推荐）、`let a+=1`、`expr`；**小数/浮点运算必须用 `bc` 或 `awk`**（如 `echo "scale=2; 10/3" | bc`）。
- **文件判断**：`-e` 存在、`-f` 普通文件、`-d` 目录、`-L` 软链、`-s` 非空、`-r/-w/-x` 权限、`f1 -nt f2` 更新、`f1 -ef f2` 同 inode。
- **字符串判断**：`-z` 为空、`-n` 非空、`==`/`=` 相等、`!=` 不等。
- **整数比较**：`-eq`（==）、`-ne`（!=）、`-gt`（>）、`-ge`（>=）、`-lt`（<）、`-le`（<=）。
- **逻辑组合**：`[ ]` 内用 `-a`（与）/`-o`（或）；**现代 Bash 脚本强烈推荐 `[[ ]]`**（支持 `&&`/`||`、通配符 `== *.sh`、正则 `=~`、且变量为空时不容易报错）。

### 常用控制结构与函数规范

- **分支**：`if ... elif ... else ... fi`；多分支等值/菜单推荐 `case "$var" in "a") ... ;; *) ... ;; esac`。
- **循环**：`for i in {1..10}` / `for ((i=0;i<10;i++))` / `while read -r line` / `until [ cond ]`。
- **循环控制**：`continue [n]`（跳过本轮）、`break [n]`（跳出 n 层循环）、`exit [code]`（终止整个脚本）。
- **函数**：必须**先定义后调用**；同名函数会静默覆盖；`return N` 范围仅限 **`0–255`**（超出会对 256 取模，如 `return 666` 实际返回 `154`！），用于传递状态码；需要返回字符串数据则用 `echo` 输出并配合 `res=$(my_func)` 捕获。

### 常见信号与 `trap` 捕捉

| 信号值 | 信号名 | 触发方式 / 含义 | 能否被 `trap` 捕获 |
| :--- | :--- | :--- | :--- |
| `1` | `SIGHUP` | 终端断开 / 通知重载配置 | 能 |
| `2` | `SIGINT` | `Ctrl+C` 中断 | 能 |
| `3` | `SIGQUIT` | `Ctrl+\` 退出 | 能 |
| `9` | `SIGKILL` | `kill -9` 强制无条件终止 | **不能！** |
| `15` | `SIGTERM` | `kill` 默认优雅终止 | 能 |
| `18` / `19` | `SIGCONT` / `SIGSTOP` | 恢复运行 / 无条件暂停 | `19` 不能 |

## 三、实操命令与配置

### 脚本标准模板与调试方法

```bash
# 调试三板斧（不改脚本即可排查）
bash -n script.sh       # 仅检查语法错误，不执行
bash -x script.sh       # 逐行打印变量展开与执行轨迹（跟踪调试神器）
bash -vx script.sh      # 同时打印原始源码与展开后执行轨迹
```

```bash
#!/usr/bin/env bash
# *************************************
# * 功能: 生产级 Shell 严格模式骨架
# * 版本: 2026-12-19
# *************************************
set -euo pipefail       # -e 遇错退出 | -u 未定义变量报错 | -o pipefail 管道任一环节失败即失败

LOG_FILE="/tmp/demo_job.log"
TMP_DIR="$(mktemp -d)"

# 清理函数：无论脚本正常结束还是异常中断均执行
cleanup() {
    local exit_code=$?
    rm -rf "${TMP_DIR}"
    echo "[$(date '+%F %T')] [INFO] cleaned up, exit=${exit_code}" >> "${LOG_FILE}"
}
trap cleanup EXIT INT TERM

log() {
    local level="${1:-INFO}"
    shift
    echo "[$(date '+%F %T')] [${level}] $*" | tee -a "${LOG_FILE}"
}

main() {
    local target="${1:-default}"
    log "INFO" "start processing target=${target}"
}

main "$@"
```

### 数组、关联数组与 `while read` 实战

```bash
# 1. 普通索引数组
services=("sshd" "crond" "nginx")
echo "元素个数: ${#services[@]}"
echo "全部元素: ${services[@]}"
echo "所有下标: ${!services[@]}"
for idx in "${!services[@]}"; do
    echo "[$idx] -> ${services[$idx]}"
done

# 2. 关联数组（类似字典/Map，必须先 declare -A！）
declare -A host_role=(
    ["web-1"]="<WEB_IP_1>"
    ["db-1"]="<DB_IP_1>"
)
for k in "${!host_role[@]}"; do
    echo "节点=${k}, 地址=${host_role[$k]}"
done

# 3. 安全逐行读取文件（防止行首尾空格丢失与反斜杠转义）
while IFS= read -r line; do
    [[ -z "${line}" || "${line}" == \#* ]] && continue
    echo "处理行: ${line}"
done < /etc/hosts
```

### `case` + 函数模块化 + 浮点数计算综合示例

```bash
#!/usr/bin/env bash
set -euo pipefail

# 计算内存使用率（bc 保留 2 位小数）
mem_usage_pct() {
    local total used pct
    read -r total used < <(free -m | awk '/^Mem:/ {print $2, $3}')
    pct=$(echo "scale=2; ${used} * 100 / ${total}" | bc)
    echo "${pct}"
}

# 获取 1/5/15 分钟负载
cpu_load_info() {
    uptime | awk -F'load average: ' '{print $2}'
}

usage() {
    echo "用法: $0 {cpu|mem|all}"
}

case "${1:-all}" in
    cpu) echo "CPU 负载: $(cpu_load_info)" ;;
    mem) echo "内存使用率: $(mem_usage_pct)%" ;;
    all)
        echo "CPU 负载: $(cpu_load_info)"
        echo "内存使用率: $(mem_usage_pct)%"
        ;;
    *) usage; exit 1 ;;
esac
```

### SSH 免密认证 + `expect` 自动化交互

生产环境中批量免密分发**优先使用密钥对**；遇上必须应答密码/提示的旧设备或批量下发场景才结合 `expect`：

```bash
# 1. 标准 SSH 免密认证（三步曲：造钥匙+锁 → 装锁 → 测免密）
ssh-keygen -t ed25519 -N "" -f ~/.ssh/id_ed25519
ssh-copy-id -i ~/.ssh/id_ed25519.pub <OPS_USER>@<REMOTE_HOST_IP>
ssh <OPS_USER>@<REMOTE_HOST_IP> "hostname && uptime"

# 2. expect 自动应答示例（Rocky/Ubuntu 需先安装 expect）
# 严禁在生产脚本中硬编码明文密码，务必通过环境变量传入！
cat > /tmp/auto_ssh_copy.exp <<'EOF'
#!/usr/bin/expect -f
set timeout 10
set host [lindex $argv 0]
set user [lindex $argv 1]
set pass $env(SSH_INIT_PASS)
spawn ssh-copy-id -o StrictHostKeyChecking=no ${user}@${host}
expect {
    "yes/no" { send "yes\r"; exp_continue }
    "password:" { send "${pass}\r" }
}
expect eof
EOF
```

### 安全动态取值提示（替代危险的 `eval`）

```bash
# 课件介绍了 eval 实现嵌套变量，但存在命令注入风险。
# Bash 4.3+ 强烈推荐使用间接引用 ${!var} 或 nameref (local -n)：
app_port=8080
ref_name="app_port"
echo "间接引用值: ${!ref_name}"   # 输出 8080，安全无注入
```

## 四、易错坑点与排障

> **风险与坑点**
> 1. **`[ ]` 中括号两侧必须留空格，变量必须加双引号**：`[$a=="root"]` 会报 syntax error；若 `$a` 为空，未加引号的 `[ $a == "root" ]` 会展开成 `[ == "root" ]` 直接崩报错！正确写法：`[ "${a}" = "root" ]` 或 `[[ "${a}" == "root" ]]`。
> 2. **赋值 `=` 两侧严禁有空格**：`name = "ops"` 会把 `name` 当成命令执行报错 `command not found`。
> 3. **数字比较误用 `==` / `<` / `>`**：在 `[ ]` 中 `>` 会被解释为**输出重定向**直接生成空文件！整数比较必须用 `-eq/-ne/-gt/-ge/-lt/-le`。
> 4. **管道右侧的 `while read` 在子 Shell 运行**：`cmd | while read line; do count=$((count+1)); done` 结束后，外部 `count` 依然是 **`0`**！解决方法：改用进程替换 `while read line; do ...; done < <(cmd)`。
> 5. **`return` 超过 255 会静默取模**：`return 666` 实际返回 `666 % 256 = 154`，极其隐蔽！
> 6. **`set -e` 与 `((count++))` 的冷门坑**：当 `count=0` 时，算术表达式 `((count++))` 的求值为 `0`，退出码为 `1`，在 `set -e` 下会直接意外终止脚本！改用 `((++count))` 或 `count=$((count + 1))`。
> 7. **Cron 执行脚本报命令找不到**：交互 Shell 有完整的 `PATH`，而 `cron` 默认 `PATH` 极简；脚本头部应显式声明 `PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`。

## 五、验证方式

> **验证步骤**
> 1. **语法与静态检查**：运行 `bash -n your_script.sh` 无报错；如已安装 `shellcheck`，运行 `shellcheck your_script.sh` 检查引号与未定义变量风险【资料未明确，需要自行上机验证】。
> 2. **`$@` 与 `$*` 区别验证**：编写测试脚本打印 `for x in "$@"` 与 `for x in "$*"`，传入 `"a b" "c"` 验证前者循环 2 次、后者循环 1 次。
> 3. **`trap` 清理验证**：在带 `trap cleanup EXIT INT TERM` 的脚本中运行 `sleep 30` 时按 `Ctrl+C`，确认日志输出清理记录且临时目录已删除。
> 4. **`return` 边界验证**：验证 `f() { return 666; }; f; echo $?` 输出 `154`。
> 5. **子 Shell 变量作用域验证**：对比 `cmd | while` 与 `while ... < <(cmd)` 结束后的计数器值。

## 六、总结与理解

从“能跑通”到“能上生产”的 Shell 脚本，只需要补齐五个工程习惯：

1. **防御性开头**：`#!/usr/bin/env bash` + `set -euo pipefail` + 显式 `PATH`。
2. **变量严规范**：引用永远加双引号 `"${var}"`，默认参数用 `${1:-default}`，函数内部一律 `local`。
3. **模块化结构**：核心逻辑拆函数、全局 `main "$@"` 入口、统一 `log()` 输出带时间戳日志。
4. **可观测与兜底**：`trap` 自动清理临时文件/锁文件，重要操作先做幂等检查（存在就跳过/对比再改）。
5. **不硬编码凭据**：密码/Token 走环境变量或密钥文件，严禁明文落盘。

> **我的理解**
> 很多初学者写 Shell 喜欢把一长串命令堆在一起，跑通一次就交差；但真正到了生产，**失败路径比成功路径更重要**——写每一行前多问一句“如果上一条命令挂了、参数少传了、脚本被重跑了两次，会发生什么？”，你的脚本就已经超越大多数人了。
