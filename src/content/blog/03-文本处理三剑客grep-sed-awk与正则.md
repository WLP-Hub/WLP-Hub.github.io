---
title: "文本处理三剑客 grep-sed-awk 与正则"
description: "围绕「文本处理三剑客 grep-sed-awk 与正则」展开。配合 cut/sort/uniq/xargs，90% 的日常日志分析都能一行命令搞定。文中按原理、核心要点、实操命令与配置、易错坑点及验证步骤组织，关键命令与配置可直接对照环境复用。"
pubDate: 2026-12-24
tags: ["Linux","grep","sed","awk","正则表达式"]
---

> **标签** ｜ Linux · grep · sed · awk · 正则表达式
>
> **摘要** ｜ 围绕「文本处理三剑客 grep-sed-awk 与正则」展开。配合 cut/sort/uniq/xargs，90% 的日常日志分析都能一行命令搞定。文中按原理、核心要点、实操命令与配置、易错坑点及验证步骤组织，关键命令与配置可直接对照环境复用。

---

# 文本处理三剑客 grep-sed-awk 与正则

> 本文面向 Linux 与云原生运维、SRE 工程师，系统梳理「文本处理三剑客 grep-sed-awk 与正则」的原理、关键概念与生产配置。文中保留可直接复用的命令、配置与报错信息，并给出易错坑点与验证步骤，适合对照环境逐项上机实践。

## 一、原理与核心概念

> **原理说明**
> Linux 运维中最核心的文本处理流被称为“**三剑客**”，三者分工极其清晰：
> - **`grep`（过滤搜索）**：负责“**查行**”，快速从文本或管道流中筛选匹配关键字/正则的行。
> - **`sed`（流式编辑器）**：负责“**改行**”，在内存中开辟**模式空间（Pattern Space）**，逐行读入 → 按条件与动作编辑 → 默认输出到终端 → 清空进入下一行。
> - **`awk`（报告生成器）**：负责“**算列与报表**”，按 `RS`（默认换行）切分记录（Record），按 `FS`（默认连续空格/Tab）切分字段（Field `$1..$NF`），再按 **`BEGIN{} → 逐行{} → END{}`** 三段式执行编程级统计与格式化输出。

### 三剑客处理流水线与 `awk` 三阶段模型

```mermaid
flowchart LR
    I["输入文本/日志流"] --> G["grep: 行过滤\n(支持 BRE/ERE)"]
    G --> S["sed: 逐行编辑\n(pattern space 增删改查)"]
    S --> A1["awk BEGIN{}\n(初始化分隔符/表头/变量)"]
    A1 --> A2["awk {逐行处理}\n(切字段 $1..$NF / 数组累加)"]
    A2 --> A3["awk END{}\n(汇总/排序/printf报表)"]
```

### 通配符 vs 正则表达式、BRE vs ERE

初学者最容易混淆 **Shell 通配符** 与 **正则表达式**：

| 维度 | Shell 文件通配符（Glob） | 正则表达式（REGEXP） |
| :--- | :--- | :--- |
| 适用对象 | **文件名**（`ls`、`cp`、`find -name`） | **文本内容**（`grep`、`sed`、`awk`、`[[ =~ ]]`） |
| 匹配语义 | **完全匹配**整个文件名 | **包含匹配**（除非用 `^...$` 锚定） |
| `*` 的含义 | 匹配任意 0 或多个字符 | 匹配**前一个字符**出现 0 次或多次 |
| `?` 的含义 | 匹配任意 1 个字符 | 匹配**前一个字符**出现 0 次或 1 次（ERE） |

**基本正则（BRE）与扩展正则（ERE）**：主要区别在于元字符 `+`、`?`、`|`、`()`、`{}` 是否需要加反斜杠 `\` 转义。

| 元字符 | BRE（默认 `grep`/`sed`） | ERE（`grep -E`/`sed -r`/`awk`） | 功能说明 |
| :--- | :--- | :--- | :--- |
| `.` | `.` | `.` | 匹配任意单个字符（除换行符） |
| `*` | `*` | `*` | 匹配前一字符 0 次或多次 |
| `+` | `\+` | `+` | 匹配前一字符 1 次或多次 |
| `?` | `\?` | `?` | 匹配前一字符 0 次或 1 次 |
| `\|` | `\\|` | `\|` | 或匹配（左或右） |
| `()` | `\(\)` | `()` | 分组捕获，配合后向引用 `\1` `\2` |
| `{m,n}` | `\{m,n\}` | `{m,n}` | 精确重复 m 到 n 次 |

> **我的理解**
> 把三剑客当成“数据处理车间”：`grep` 是门口**安检员**（挑出要看的行），`sed` 是流水线**修图工**（批量替换/删除/插入），`awk` 是财务室**会计**（把每行撕成表格列，做加总、去重、统计并打成漂亮报表）。配合 `cut`/`sort`/`uniq`/`xargs`，90% 的日常日志分析都能一行命令搞定。

## 二、核心要点

### 常用辅助文本工具速查（含 `D04/作业题.md` 考点）

- **`cut`**：按字符或分隔符提列。例：`cut -d':' -f2 data.txt` 提取冒号分隔的第 2 列。
- **`tr`**：字符集替换/压缩/删除。例：`tr -s ' '` 压缩连续空格；`tr -d '\r'` 删除回车符。
- **`sort`**：排序。**数值升序必须加 `-n`**（否则字典序会把 `10` 排在 `2` 前面！），`-r` 逆序，`-k2` 按第 2 列，`-t':'` 指定分隔符，`-u` 去重。
- **`uniq`**：去除**相邻**重复行。全局去重统计必须**先 `sort` 再 `uniq -c`**；若只需去相邻重复直接 `uniq logs.txt`。
- **`xargs`**：将标准输入转为命令行参数，`-I{}` 指定占位符，`-n` 控制每批个数，`-0` 配合 `find -print0` 安全处理含空格文件名。
- **`find`**：实时精确查找（对比离线库 `locate` + `updatedb`），支持 `-name`、`-type f|d|l`、`-size +10M`、`-mtime +7`、`-perm -4000`、`-empty`、`-exec cmd {} \;`。
- **`tar` / `zip`**：打包压缩（`tar -zcvf` 打包 gzip、`tar -xf pkg.tar.gz -C /dst` 解压、`tar -tvf` 预览不解压；`unzip pkg.zip -d /dst`）。

### `grep` / `sed` / `awk` 核心参数与内置变量

| 工具 | 高频选项/变量 | 核心作用 |
| :--- | :--- | :--- |
| **`grep`** | `-i` `-n` `-v` `-r` `-E` `-o` `-w` `-x` `-c` `-l` `-A/-B/-C N` | 忽略大小写、行号、取反、递归、扩展正则、仅输出匹配串、**整词**、**整行精确匹配**（考点：`grep -x 'port=8080' config.conf`）、计数、仅文件名、上下文行 |
| **`sed`** | `-n` `-e` `-f` `-r`（或 `-E`）`-i` `-i.bak` | 静默模式空间、多点编辑、脚本文件、扩展正则、**原地修改（强烈建议用 `-i.bak` 先备份）** |
| **`sed` 动作** | `p` `d` `s###g` `a\` `i\` `c\` `y///` `=` `!` `w` `r` | 打印、删除、替换、后追加、前插入、整行替换、字符转换、打印行号、取反、写文件、读文件 |
| **`awk` 选项** | `-F` `-v var=val` `-f file` | 指定输入字段分隔符、传递自定义变量、读取 awk 脚本文件 |
| **`awk` 变量** | `$0` `$1..$NF` `NR` `FNR` `NF` `FS` `OFS` `RS` `ORS` `FILENAME` | 整行、第 n/最后列、全局行号、多文件独立行号、列数、输入/输出列分隔符、输入/输出记录分隔符、文件名 |

### 锚定符号与高频正则速查

- **位置锚定**：`^` 行首、`$` 行尾、`^$` 空行、`^[[:space:]]*$` 含空白字符的空行、`\<`/`\>` 或 `\b` 单词边界。
- **分组与后向引用**：`sed -r 's/(pattern1)(pattern2)/\2-\1/'`，`&` 引用整段匹配内容。
- **字符类**：`[:digit:]`、`[:alpha:]`、`[:alnum:]`、`[:space:]`、`[:upper:]`、`[:lower:]`。

## 三、实操命令与配置

### `grep` 与辅助工具组合实战

```bash
# 1. 配置文件去注释去空行（生产排障最高频！）
grep -Ev '^[[:space:]]*#|^[[:space:]]*$' /etc/ssh/sshd_config

# 2. 精确整行匹配 vs 单词匹配（避免匹配到 port=8080backup）
grep -x 'port=8080' config.conf
grep -w 'ftp' /etc/passwd

# 3. 统计日志报错与查看上下文
grep -ni -C 3 "error" /var/log/messages
grep -rn "timeout" /etc/nginx/

# 4. cut + sort + uniq + xargs 流水线
cut -d':' -f1,7 /etc/passwd | sort -t':' -k2 | head -n 10
sort -n numbers.txt                     # 按数值大小升序排序
sort logs.txt | uniq -c | sort -nr      # 全局统计并按频次降序

# 5. find 批量定位与安全清理
find /var/log -type f -name "*.log" -size +100M -mtime +7 -ls
find /tmp/test -type f -name "*.bak" -print0 | xargs -0 -I{} mv {} /tmp/archive/
```

### `sed` 增删改查与分组提取实战

```bash
# 1. 精准打印行/范围/步进/取反
sed -n '2p' sed.txt                      # 仅打印第 2 行（不加 -n 会多打一遍模式空间）
sed -n '1p;3p' sed.txt                   # 打印第 1 和第 3 行
sed -n '1~2p' sed.txt                    # 打印奇数行（2~2p 偶数行）
sed -n '2!p' sed.txt                     # 取反：不打印第 2 行
sed -n '/sed4/=' sed.txt                 # 打印匹配行的行号
sed -n '/^\[Service\]/,/^\[/p' app.service  # 提取 INI 风格配置段

# 2. 原地备份替换、分隔符切换与指定行/列替换
sed -i.bak 's#sed#SED#g' sed.txt         # 全局替换并生成 sed.txt.bak 备份
sed -i '2s#SED#sed#' sed.txt             # 仅替换第 2 行第 1 个匹配
sed -i '3s#SED#sed#2' sed.txt            # 仅替换第 3 行第 2 个匹配
sed -i 's/PermitRootLogin.*/PermitRootLogin prohibit-password/' /etc/ssh/sshd_config

# 3. 追加(a)、插入(i)、删除(d)与多点编辑(-e)
sed -i '2a\added_after_line2' sed.txt    # 第 2 行后追加
sed -i '1i\# header comment' sed.txt     # 第 1 行前插入
sed -i '/^$/d' config.conf               # 删除所有空行
sed -n -e '1p' -e '3p' sed.txt           # 多点编辑

# 4. ERE 分组捕获提取路径与网卡 IP（使用占位符示意输出）
echo '/etc/sysconfig/network' | sed -r 's#(.*\/)([^/]+\/?$)#\1#'   # 输出：/etc/sysconfig/
echo '/etc/sysconfig/network' | sed -r 's#(.*\/)([^/]+\/?$)#\2#'   # 输出：network
# 从 ifconfig 或 ip 命令输出提取 IP：
ip -4 addr show eth0 | sed -nr 's#.*inet ([0-9.]+)/.*#\1#p'
```

### `awk` 字段提取、数组去重计数与 Nginx 日志分析实战

```bash
# 1. 多分隔符与格式化输出（BEGIN/主体/END 三段式）
awk -F':' 'BEGIN{OFS=" -> "} NR<=5 {print NR, $1, $NF}' /etc/passwd
awk -F'[/]+' '{print $2}' domain.txt | sort | uniq -c
awk '{printf "%-10s %6.2f%%\n", $1, $2}' report.txt

# 2. 经典去重：!a[$0]++（保持原始顺序，比 sort|uniq 更快且不打乱顺序）
awk '!seen[$0]++' array.txt

# 3. 统计词频与字段求和
echo "a.b.c,c.d" | awk -F'[.,]' '{for(i=1;i<=NF;i++)a[$i]++} END{for(k in a)print k,a[k]}'
awk -F':' '$3>=1000 {sum++; print $1,$3} END{print "普通用户数:", sum}' /etc/passwd

# 4. 流程控制：next 跳过当前行、nextfile 跳过当前文件剩余行
awk 'NR==2{next} {print NR,$0}' awk.txt
awk 'FNR==3{nextfile} {print FILENAME,FNR,$0}' awk.txt awk.txt

# 5. 生产高频：Nginx access.log 多维统计（PV / Top10 IP / 状态码分布）
awk '{ip[$1]++; code[$9]++}
END {
    print "=== 状态码统计 ==="
    for (c in code) printf "%s: %d\n", c, code[c]
    print "=== Top IP ==="
    for (i in ip) printf "%d %s\n", ip[i], i
}' /var/log/nginx/access.log | sort -nr | head -n 15

# 6. 精确控制 exit 状态码（注意 BEGIN 中 exit 仍会执行 END 块！）
awk 'BEGIN{flag=1; exit 2} END{if(flag) exit 1}'
echo $?   # 输出 1，而非 2
```

### 生产级正则校验模板（IP / 手机号 / 邮箱 / URL）

```bash
# 1. 合法 IPv4 校验正则（逐段限制 0-255，避免 999.999.999.999 误匹配）
grep -Eo '\b((25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])\.){3}(25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])\b' file.txt

# 2. 中国大陆手机号正则（1 开头 11 位）
grep -Eo '\b1[3-9][0-9]{9}\b' users.txt

# 3. 常见邮箱校验正则
grep -E '^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$' emails.txt

# 4. 提取 HTTP/HTTPS 网址
grep -Eo 'https?://[A-Za-z0-9.-]+(:[0-9]+)?(/[^[:space:]"]*)?' access.log
```

## 四、易错坑点与排障

> **风险与坑点**
> 1. **`sed -ni` 致命误用（课件重点警告）**：千万不要把 `-n` 和 `-i` 拼成 `sed -ni 's/a/b/p' file` 随意跑！因为 `-n` 抑制了未匹配行输出，原地写回会直接**清空未匹配的所有文件内容**。另外 `-ir` 不受 GNU sed 支持，应写 `-ri` 或 `-r -i`。
> 2. **管道中误用 `sed -i`**：`cat file | sed -i ...` 是无意义的报错写法，`-i` 只能作用于实际文件参数，且不可在 macOS 与 Linux 间混用（macOS 须 `sed -i ''`）。
> 3. **`awk` 引用 Shell 变量与引号陷阱**：在单引号 `'...'` 中 `$var` 不会被 Shell 展开，必须用 `awk -v v="$SHELL_VAR" '{print v}'` 安全传参；且 `awk` 内部打印**字段或变量不要加双引号**（`print "$1"` 会原样输出 `$1` 字面量！）。
> 4. **`awk` 多列忘记写逗号**：`print $1$3` 会把两列无缝拼接成 `nihaoawk2`；写逗号 `print $1,$3` 才会自动插入 `OFS`（默认空格）。
> 5. **`sort` 未加 `-n` 导致数值排序错乱**：默认按 ASCII 字典序排，`10` 排在 `2` 前面。
> 6. **`uniq` 未先 `sort`**：`uniq` **只去重相邻重复行**，统计日志 Top IP 若忘记前置 `sort`，同一 IP 会被拆分统计多行。
> 7. **BRE 与 ERE 混淆**：用默认 `grep` 写 `a|b` 或 `a+` 会当成字面量字符匹配不到东西，需要么用 `grep -E` 要么转义。
> 8. **`awk` 的 `exit` 仍会触发 `END{}`**：在 `BEGIN{}` 或主体中调用 `exit 2`，如果 `END{}` 块里存在且又执行了 `exit 1`，最终返回码是 **`1`**。

## 五、验证方式

> **验证步骤**
> 1. **配置净化验证**：运行 `grep -Ev '^[[:space:]]*#|^[[:space:]]*$' /etc/ssh/sshd_config`，预期仅输出有效配置行，无空行与注释行。
> 2. **`sed` 备份与替换验证**：对测试副本执行 `sed -i.bak 's/foo/bar/g' demo.txt`，检查生成 `demo.txt.bak` 原文件且 `diff demo.txt.bak demo.txt` 差异精准。
> 3. **`awk` 数组去重与计数验证**：用 `printf "a\nb\na\nc\n" | awk '!seen[$0]++'` 验证输出保持原序且去重为 `a b c`。
> 4. **IP 正则边界验证**：构造含 `127.0.0.1`、`0.0.0.0`、`999.1.1.1`、`256.0.0.1` 的测试文本，运行 IPv4 校验正则，预期仅命中合法的 `127.0.0.1` 与 `0.0.0.0`。
> 5. **状态码验证**：测试 `awk 'BEGIN{flag=1; exit 2} END{if(flag) exit 1}'; echo $?`，预期打印 `1`。

## 六、总结与理解

掌握三剑客的核心在于**选对工具、少走弯路**：

- **只要找行**（包含/排除/统计行数/上下文）：首选 `grep -E`（或 `-v`/`-x`/`-C`）。
- **只要改行**（批量替换/删空行/增删行/提取分组）：首选 `sed -r` / `sed -i.bak`。
- **只要切列算账**（自定义分隔符、求均值/总和、按字段分组统计、格式化报表）：首选 `awk` + 关联数组 `a[$1]++`。

> **我的理解**
> 把“文本流”想象成一张二维表：`grep` 做 **SQL 的 `WHERE`**，`sed` 做 **`UPDATE`/`DELETE`**，`awk` 则承包了 **`SELECT 列 + GROUP BY + SUM/COUNT + 报表打印`**。再加上 `sort`（`ORDER BY`）和 `uniq`（`DISTINCT`），Linux 终端就是最轻量、最快的实时数据分析引擎。
