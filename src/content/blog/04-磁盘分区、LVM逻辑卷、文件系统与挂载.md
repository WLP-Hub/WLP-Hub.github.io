---
title: "磁盘分区、LVM 逻辑卷、文件系统与挂载"
description: "围绕「磁盘分区、LVM 逻辑卷、文件系统与挂载」展开。若涉及多盘聚合、弹性扩缩容或数据冗余，则在物理盘与文件系统之间插入 RAID（解决性能/硬件容错）与 LVM（解决动态弹性扩缩容）抽象层。文中按原理、核心要点、实操命令与配置、易错坑点及验证步骤组织，关键命令与配置可直接对照环境复用。"
pubDate: 2026-12-24
tags: ["Linux","磁盘管理","LVM","RAID","文件系统"]
---

> **标签** ｜ Linux · 磁盘管理 · LVM · RAID · 文件系统
>
> **摘要** ｜ 围绕「磁盘分区、LVM 逻辑卷、文件系统与挂载」展开。若涉及多盘聚合、弹性扩缩容或数据冗余，则在物理盘与文件系统之间插入 RAID（解决性能/硬件容错）与 LVM（解决动态弹性扩缩容）抽象层。文中按原理、核心要点、实操命令与配置、易错坑点及验证步骤组织，关键命令与配置可直接对照环境复用。

---

# 磁盘分区、LVM 逻辑卷、文件系统与挂载

> 本文面向 Linux 与云原生运维、SRE 工程师，系统梳理「磁盘分区、LVM 逻辑卷、文件系统与挂载」的原理、关键概念与生产配置。文中保留可直接复用的命令、配置与报错信息，并给出易错坑点与验证步骤，适合对照环境逐项上机实践。

## 一、原理与核心概念

> **原理说明**
> 一块裸物理硬盘想要在 Linux 中持久化存取业务数据，必须遵循标准的三步链路：**设备分区（Partition） → 创建文件系统/格式化（mkfs） → 挂载到目录树（mount / `/etc/fstab`）**。若涉及多盘聚合、弹性扩缩容或数据冗余，则在物理盘与文件系统之间插入 **RAID**（解决性能/硬件容错）与 **LVM**（解决动态弹性扩缩容）抽象层。

### 磁盘存储全栈抽象与 LVM 核心层次

```mermaid
flowchart TB
    subgraph HW["物理存储层"]
        D1["/dev/sdb (20G)"]
        D2["/dev/sdc (20G)"]
        D3["/dev/sdd (20G)"]
    end
    subgraph RAID["可选冗余层 (RAID卡 / mdadm)"]
        R["RAID 0 / 1 / 5 / 6 / 10"]
    end
    subgraph LVM["LVM 逻辑卷层 (Device Mapper /dev/dm-#)"]
        PV["PV 物理卷\n(/dev/sdb1, /dev/sdc1)"] --> VG["VG 卷组存储池 (固定 PE 大小, 默认 4M)\ntestvg"]
        VG --> LV["LV 逻辑卷 (LE 与 PE 一一对应)\n/dev/testvg/lv1 → /dev/mapper/testvg-lv1"]
    end
    subgraph FS["文件系统与挂载层"]
        MK["mkfs.ext4 / mkfs.xfs (UUID)"] --> MT["mount / /etc/fstab\n/data"]
    end
    D1 & D2 & D3 --> R
    D1 & D2 --> PV
    LV --> MK
```

### MBR vs GPT 分区表原理对比

| 对比项 | MBR（msdos / 传统 BIOS） | GPT（GUID / UEFI 推荐） |
| :--- | :--- | :--- |
| 分区表容量限制 | 单盘最大 **`2 TiB`**（32 位寻址） | 理论上高达 **`8 ZiB`**（64 位寻址） |
| 分区数量上限 | 最多 **4 个主分区**（或 3 主 + 1 扩展，扩展内划逻辑分区 ≥5） | 默认支持 **128 个主分区**（无扩展/逻辑之分） |
| 冗余备份 | 无（仅第 0 扇区 512B：446B 引导 + 64B 分区表 + `55AA` 标志） | 磁盘首尾**双备份** + CRC32 校验 |
| 管理命令 | `fdisk`、`parted` | `gdisk`、`parted`、新版 `fdisk` |

### LVM 术语关系（`PV / VG / LV / PE / LE`）

- **PV（Physical Volume）**：物理卷，可由整盘或分区初始化而成；未加入 VG 时 `PE Size = 0`。
- **VG（Volume Group）**：卷组池，聚合多个 PV；在 `vgcreate -s` 时确定 **PE（Physical Extent）** 大小（默认 **`4 MiB`**），同一 VG 内所有 PV 的 PE 大小一致，创建后不可修改。
- **LV（Logical Volume）**：逻辑卷，从 VG 切出，内部由 **LE（Logical Extent）** 构成（1 LE = 1 PE）。Linux 底层通过 `device-mapper` 映射为 `/dev/dm-#`，并暴露两个等价软链接路径：`/dev/VG_NAME/LV_NAME` 和 `/dev/mapper/VG_NAME-LV_NAME`。

> **我的理解**
> 把多块硬盘想象成几袋散装面粉（裸盘）：**PV** 是拆袋倒进统一容器前的称重登记，**VG** 是个大面缸（把所有面粉混在一起形成总存储池，PE 就是量杯刻度），**LV** 是从缸里按需舀出来的面团（文件系统）。以后面不够用，往缸里再倒一袋（`vgextend`），再舀给原面团（`lvextend -r`），业务完全无感知。

## 二、核心要点

### 常见磁盘命名与存储排查工具分工

- **设备命名**：SATA/SCSI/虚拟盘 `/dev/sd[a-z]`（分区 `/dev/sda1`）；KVM 虚拟盘 `/dev/vd[a-z]`；NVMe 固态 `/dev/nvme0n1`（分区 `/dev/nvme0n1p1`）。
- **四大查看工具职责区分**：
  - `lsblk -f`：查看**设备拓扑、分区、文件系统类型、LABEL、UUID、挂载点**。
  - `df -Th` / `df -i`：查看**已挂载文件系统**的容量与 inode 使用率（排查磁盘空间）。
  - `du -sh dir`：统计**指定目录实际占用大小**（`-d 1` 控制深度，`-x` 不跨文件系统）。
  - `dd`：按块复制/生成测试文件、备份 MBR（前 512 字节）、读写测速。

### `ext4` vs `XFS` 核心特性对比（生产选型必背）

| 特性 | `ext4` | `XFS`（RHEL/Rocky 默认） |
| :--- | :--- | :--- |
| 扩容（在线） | ✅ `resize2fs /dev/vg/lv` | ✅ `xfs_growfs <挂载点>` |
| **缩容（离线）** | ✅ 支持（需 `umount` → `e2fsck -f` → `resize2fs` → `lvreduce`） | **❌ 不支持直接缩容！**（仅能备份→重建→恢复） |
| 大文件/高并发 IO | 良好 | **更优**（64 位高性能日志文件系统） |
| 信息查看工具 | `tune2fs -l`、`dumpe2fs -h` | `xfs_info <挂载点或设备>` |
| 故障修复工具 | `e2fsck -f`（或 `fsck.ext4`） | `xfs_repair`（`-n` 只检不修） |
| 卷标修改 | `e2label /dev/sdb1 NEW_LABEL` | `xfs_admin -L`【资料未明确，需要自行上机验证】 |

### 常见 RAID 级别对比（含容量与容错）

| RAID 级别 | 最少盘数 | 可用容量 | 允许坏盘数 | 读写性能与典型场景 |
| :--- | :--- | :--- | :--- | :--- |
| **RAID 0** | 2 | `N` | **0（无容错）** | 读写翻倍，仅用于临时缓存/无重要数据场景 |
| **RAID 1** | 2 | `N/2`（50%） | 1（镜像对） | 写一般、读快，适合 OS 系统盘 |
| **RAID 5** | 3 | `N - 1` | **1** | 分布式奇偶校验，读快写略慢（写惩罚），通用均衡 |
| **RAID 6** | 4 | `N - 2` | **2** | 双奇偶校验，大容量硬盘防重建期间再坏盘 |
| **RAID 10** | 4 | `N/2`（50%） | 每镜像组坏 1 | **先镜像再条带**，性能与容错兼备，适合核心数据库 |

### `/etc/fstab` 六字段标准格式

```text
<设备/UUID/LABEL>   <挂载点>   <文件系统类型>   <挂载选项>        <dump>  <fsck>
UUID=xxxx-xxxx      /data      xfs              defaults,noatime  0       0
```

- **强烈建议使用 `UUID=`**（通过 `blkid` 获取），防止重启或热插拔后 `/dev/sdb` 漂移成 `/dev/sdc` 导致挂错盘。
- **`<dump>`**：`0` 不备份，`1` 每天备份。**`<fsck>`**：`0` 不自检（XFS 通常设 `0`），`1` 根分区优先自检，`2` 其他 ext 分区次之。
- **高频 `-o` 选项**：`defaults`（`rw,suid,dev,exec,auto,nouser,async`）、`ro/rw`、`noatime`（不更新读时间戳提升性能）、`noexec`、`nosuid`、`nodev`、`_netdev`（NFS/网络盘等待网络就绪）、`nouuid`（**挂载同 UUID 的 XFS LVM 快照必加！**）、`bind`（目录绑定挂载）。

### Swap 交换分区定位

Swap 是内存不足时的磁盘缓冲机制，但会严重拖慢高并发服务延迟。**生产环境主流中间件（Kubernetes kubelet、Redis、Elasticsearch、数据库等）通常建议禁用或极低化 `vm.swappiness`**。

## 三、实操命令与配置

### 磁盘查看、测速与 MBR 备份

```bash
# 1. 全局查看块设备与文件系统
lsblk -f
df -Th && df -i
du -sh -d 1 /var/log/

# 2. dd 读写测速与指定偏移替换
dd if=/dev/zero of=/tmp/1Gb.file bs=1M count=1024 oflag=direct
dd if=/tmp/1Gb.file of=/dev/null bs=64k
rm -f /tmp/1Gb.file
# 备份 MBR 前 512 字节（包含引导代码与分区表）
dd if=/dev/sda of=/root/mbr_backup.bin bs=512 count=1
```

### 分区（`fdisk` / `parted`）、格式化与持久化挂载

```bash
# 1. fdisk 交互式/非交互分区（新盘建议 GPT：先 g 再 n）
fdisk -l /dev/sdb
echo -e 'n\np\n\n\n\nw' | fdisk /dev/sdb    # 快速创建整盘主分区
partprobe /dev/sdb                          # 通知内核重读分区表

# 2. parted 处理 >2TB GPT 大盘
parted /dev/sdc mklabel gpt
parted -s /dev/sdc mkpart primary xfs 0% 100%

# 3. 格式化与属性查看
mkfs.ext4 /dev/sdb1
mkfs.xfs -f /dev/sdc1
blkid /dev/sdb1 /dev/sdc1
tune2fs -l /dev/sdb1 | head -n 20           # ext4 元数据检查
xfs_info /dev/sdc1                          # xfs 元数据检查（已挂载时也可传挂载点）

# 4. 临时挂载与持久化写入 /etc/fstab
mkdir -p /mount/ext /mount/xfs
mount -o ro /dev/sdb1 /mount/ext            # 只读挂载测试
mount -t xfs /dev/sdc1 /mount/xfs
UUID_VAL=$(blkid -s UUID -o value /dev/sdc1)
echo "UUID=${UUID_VAL} /mount/xfs xfs defaults,noatime 0 0" >> /etc/fstab

# 5. 重载并校验 fstab（改完务必验证，严禁直接重启！）
systemctl daemon-reload
mount -a
findmnt --verify
```

### LVM 完整生命周期：创建 → 在线扩容 → ext4 离线缩容 → 快照 → 删除

```bash
# 1. 创建 PV → VG → LV
pvcreate /dev/sdb1 /dev/sdc1
vgcreate -s 16M testvg /dev/sdb1 /dev/sdc1      # 指定 PE 大小为 16MiB
lvcreate -l 100 -n lv1 testvg                   # 按 PE 个数创建（100*16M=1.56G）
lvcreate -L 5G -n lv2 testvg                    # 按容量创建
lvcreate -l 20%FREE -n lv3 testvg               # 按剩余空间百分比创建
pvs && vgs && lvs

# 2. 格式化与挂载
mkfs.ext4 /dev/testvg/lv1
mkdir -p /mount/lvm
mount /dev/testvg/lv1 /mount/lvm

# 3. 在线扩容（推荐 -r 一步到位自动同步文件系统！）
pvcreate /dev/sdd1
vgextend testvg /dev/sdd1                       # 扩容 VG 池
lvextend -r -L +5G /dev/testvg/lv1              # ext4 / xfs 均自动在线扩！
# 分步等效写法：
# lvextend -l +100%FREE /dev/testvg/lv1
# ext4: resize2fs /dev/testvg/lv1
# xfs : xfs_growfs /mount/lvm                   # 注意 xfs_growfs 后跟挂载点！

# 4. 离线缩容（仅限 ext4！操作前务必备份数据！）
umount /mount/lvm
e2fsck -f /dev/testvg/lv1                       # 第一步：强制检测
resize2fs /dev/testvg/lv1 1G                    # 第二步：先缩文件系统
lvreduce -L 1G /dev/testvg/lv1                  # 第三步：再缩逻辑卷
mount /dev/testvg/lv1 /mount/lvm

# 5. LVM 快照（COW）创建与回滚
lvcreate -L 500M -s -n lv1_snap /dev/testvg/lv1
# XFS 快照只读挂载验证必须带 nouuid：mount -o ro,nouuid /dev/testvg/lv1_snap /mnt/snap
umount /mount/lvm
lvconvert --merge /dev/testvg/lv1_snap          # 合并回滚快照（若为根卷需重启生效）

# 6. 迁移单块 PV 数据并彻底清理 LVM（逆序：LV → VG → PV）
pvmove /dev/sdb1                                # 将 sdb1 上的 PE 在线迁至同 VG 其他 PV
vgreduce testvg /dev/sdb1
umount /mount/lvm
lvremove -f /dev/testvg/lv1
vgremove testvg
pvremove /dev/sdb1 /dev/sdc1 /dev/sdd1
```

### 文件系统损坏修复与 Swap 管理

```bash
# 1. ext4 超级块损坏修复（必须先 umount！利用备份超级块与日志恢复）
umount /dev/sdb1
e2fsck -f -y /dev/sdb1

# 2. xfs 检查与修复（必须先 umount！）
xfs_repair -n /dev/sdc1                         # 只读检查不修改
# xfs_repair /dev/sdc1                          # 确认后正式修复

# 3. 临时与永久禁用 Swap（如部署 K8s 前置要求）
swapoff -a
sed -ri '/\sswap\s/s/^/#/' /etc/fstab
swapon --show                                   # 无输出即已关闭
```

## 四、易错坑点与排障

> **风险与坑点**
> 1. **`/etc/fstab` 写错 UUID 或拼写错误导致开机进 `emergency` 模式**：修改 `/etc/fstab` 后**必须**先执行 `systemctl daemon-reload && mount -a && findmnt --verify` 验证通过才允许重启！若已故障进入 emergency 模式，输入 root 密码后 `mount -o remount,rw /`（旧版系统需要），注释错误行后重启。
> 2. **XFS 试图缩容**：`lvreduce` 对 XFS 逻辑卷强行缩容会**直接毁坏整个文件系统且无法修复**！XFS 只支持扩容，缩容唯一方案是备份数据 → 删除重建小 LV → 恢复数据。
> 3. **重复挂载覆盖视图**：同一个挂载点先后挂载设备 A 和设备 B 时，不会报错，但**只看得到后挂载的 B**，A 的数据被暂时遮蔽（`umount` B 后重新显露）。
> 4. **对正在挂载使用的文件系统执行 `e2fsck` / `xfs_repair`**：极易导致元数据二次损坏，修复前必须先 `umount`。
> 5. **误用 `tune2fs` / `dumpe2fs` / `e2label` 操作 XFS 分区**：会报错 `超级块中的幻数有错`（Bad magic number in super-block），XFS 请改用 `xfs_info` / `xfs_repair`。
> 6. **`lvextend` 后忘记同步文件系统**：执行完 `lvextend` 后 `lvs` 变大了，但 `df -h` 容量没变，原因就是没有加 `-r` 或未跟上 `resize2fs` / `xfs_growfs`。
> 7. **直接用 `mount -a` 验证对已挂载行的选项修改**：`mount -a` 只对**新增行**生效，修改既有挂载选项须 `mount -o remount /path` 或卸载重挂。
> 8. **挂载 XFS 快照报错 `Filesystem has duplicate UUID`**：因为快照与源卷 UUID 完全相同，挂载命令必须加上 `-o ro,nouuid`。

## 五、验证方式

> **验证步骤**
> 1. **分区与格式化验证**：`lsblk -f` 确认新分区显示正确 `FSTYPE`（`ext4`/`xfs`）及非空 `UUID`。
> 2. **持久化挂载验证**：执行 `systemctl daemon-reload && mount -a` 无报错，再执行 `findmnt /mount/xfs` 与 `df -Th` 确认挂载点与选项生效。
> 3. **LVM 在线扩容验证**：扩容前后对比 `lvs` 与 `df -h /mount/lvm`，确认二者容量同步增长且原有测试文件完好无损。
> 4. **ext4 离线缩容验证**：按 `umount → e2fsck -f → resize2fs → lvreduce → mount` 顺序完成后，核对 `lvs`、`df -h` 及文件内容完整性。
> 5. **损坏恢复演练验证**：在**独立测试分区**用 `dd` 破坏前 1MB（切勿对生产盘操作！），卸载后用 `e2fsck` 恢复并重新挂载确认文件可读。

## 六、总结与理解

存储管理的核心可以浓缩成“**三层口诀**”：

- **常规盘使用**：分区（`fdisk`/`parted`）→ 格式化（`mkfs`）→ 取 `UUID`（`blkid`）→ 写 `/etc/fstab` → `mount -a` 校验。
- **LVM 弹性扩容**：`pvcreate` → `vgcreate/vgextend` → `lvcreate/lvextend -r`（**永远优先记 `-r`**，避免忘扩文件系统）。
- **排障与安全底线**：**XFS 不缩容、修复先卸载、fstab 改完必 `mount -a`、容量异常查 `df -h`/`df -i`/`lsof | grep deleted`**。

> **我的理解**
> 第一次操作 `fdisk`、`mkfs` 和 `lvreduce` 时总会手心冒汗，本质是因为不熟悉“**分区表、文件系统元数据、数据块**”三者是分开的。只要牢记：先改小里的（文件系统）再改大外的（LV），先放大外的（LV）再放大里的（文件系统），顺序永远不会出错。
