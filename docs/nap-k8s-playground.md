# 在 Mac 上把一个 Pod 换掉，刚才写的文件还在吗？

如果你用过 Docker 的命名卷，可以先猜一次：一个容器写下自己的名字，换个容器挂上同一个卷，读到的会是谁的名字？这堂课把问题搬到 Kubernetes。你会在旧 Pod 写下它的主机名，只删除这个 Pod，然后让新 Pod 打开原文件。

## 第一部分 · 一台 Mac、一个节点、一份文件

先打开 Mac 上的 Docker Desktop和一个**新的本地终端窗口**。下面四样东西各有位置。

| 在哪里 | 是什么 | 这次用它做什么 |
|---|---|---|
| Mac 终端 | `k3d`，管理本地教学集群的工具 | 请 Docker 创建一个全新的集群 |
| Mac 终端 | `kubectl`，Kubernetes 客户端 | 按连接配置向集群的 API 发请求 |
| 本机 Docker 中 | 运行 K3s 的节点容器。K3s 是 Kubernetes 的一种发行版 | 这一个节点既提供 API，也运行工作负载 |
| K3s 节点上 | Pod，Kubernetes 调度的一组容器 | 本课的 Pod 只有一个应用容器，文件写进它挂载的卷 |

除标明「Pod 内」的三步外，每个命令都在**同一个 Mac 终端**输入。一次运行一框，核对下面的结果才继续。看到重名、报错或不符就停在该步。特别是创建失败时，不取同名旧集群的配置继续练习。

### 准备一个只属于这次实验的连接

Docker context 是一组有名字的连接设置。先查看这台 Mac 上 Docker Desktop 的连接设置（通常叫 `desktop-linux`，若本机另有已核实的名字，在这一框代入）。

```sh
docker context inspect --format '{{.Endpoints.docker.Host}}' desktop-linux
```

确认输出是本机 Docker Desktop 的 Unix socket（Mac 上用来连接引擎的文件地址，以 `unix:///` 开头）。无法确认归属就停。把完整地址抄进实验笔记。下文每次都把引号里的 `unix:///LAB_SOCKET` 整段换成笔记里的完整地址，保留引号。

命令开头的 `env -u DOCKER_CONTEXT` 让这一条命令忽略终端指定的连接名，`DOCKER_HOST` 指定它要用的地址。这样中途切换 Docker 连接，实验仍使用同一地址。

```sh
env -u DOCKER_CONTEXT DOCKER_HOST='unix:///LAB_SOCKET' docker version
```

看到 Client 版本，并确认 Server 显示你这台 Mac 的 Docker Desktop 版本才继续。首次创建需要本机能取得 k3d/K3s 所需镜像，节点也要能拉取下面的 nginx 镜像。

```sh
env -u DOCKER_CONTEXT DOCKER_HOST='unix:///LAB_SOCKET' k3d version
```

本课核对的是 k3d v5.9.0。看到 5.9 系列再继续。

```sh
mkdir -m 700 "$HOME/nap-pod-lab"
```

成功时没有输出。目录已存在就停，旧实验文件也算重名。

```sh
cd "$HOME/nap-pod-lab"
```

成功才继续。后面的本地文件都放这里。

```sh
pwd
```

看到自己主目录下的 `nap-pod-lab` 才继续。把完整路径记在实验笔记里。

**先说清楚 kubeconfig 会写到哪里。** 这个文件保存 API 地址、登录凭据和连接名。k3d 5.9 创建集群时默认写入配置并选中新连接。下面的创建命令用 `KUBECONFIG="$PWD/lab.config"` 把这两个动作限定在全新实验目录的一份文件里；变量只对这条命令生效。这份文件决定 kubectl 访问哪个集群，k3d 操作哪个 Docker 引擎则由上面的 socket 地址决定。无需合并个人配置或运行 `use-context`。实验配置含凭据，请勿分享。[k3d 5.9 创建逻辑](https://github.com/k3d-io/k3d/blob/v5.9.0/cmd/cluster/clusterCreate.go#L156-L169) · [配置路径选择](https://github.com/k3d-io/k3d/blob/v5.9.0/pkg/client/kubeconfig.go#L289-L296)

```sh
kubectl --kubeconfig /dev/null version --client
```

看到 Client Version 就有客户端了。这一步没有连接 Kubernetes。

```sh
env -u DOCKER_CONTEXT DOCKER_HOST='unix:///LAB_SOCKET' k3d cluster list
```

只读集群名列表。**必须没有** `nap-pod-lab` 这一行，包括已停止的同名集群。列表失败也停。

```sh
env -u DOCKER_CONTEXT DOCKER_HOST='unix:///LAB_SOCKET' KUBECONFIG="$PWD/lab.config" k3d cluster create nap-pod-lab
```

只在明确报告新集群创建成功且没有写配置的警告时继续。默认一个 server 节点、零个 agent 节点；Docker 中额外的负载均衡容器不算节点。

```sh
env -u DOCKER_CONTEXT DOCKER_HOST='unix:///LAB_SOCKET' docker container inspect --format '{{.Id}}' k3d-nap-pod-lab-server-0
```

把输出的容器 ID（完整的 64 个十六进制字符） 抄在同一条 socket 记录旁。它标识刚创建的节点容器。以后即使有人重建同名集群，新容器的 ID 也会不同。

```sh
kubectl --kubeconfig ./lab.config config get-contexts
```

只应有一个连接 `k3d-nap-pod-lab`，且前面有星号。这里 kubectl 的 **context（CTX）** 就是这个本地连接名，不是 IP。以下每条 kubectl 命令都指定这个独立文件。文件缺失或连接失败就停。

```sh
kubectl --kubeconfig ./lab.config get nodes
```

只应看到 `k3d-nap-pod-lab-server-0` 一个节点。等到 STATUS 为 Ready。后面若有等待步骤，短暂未就绪可以重看同一条只读命令；几分钟仍不符合就保留现场。

### 给应用一份单独的存储

```sh
kubectl --kubeconfig ./lab.config create namespace nap-file-lab
```

看到 `namespace/nap-file-lab created` 才继续。namespace 是本集群内的一块命名范围，本课的应用资源全放这里。后面的 `-n nap-file-lab` 就是选它。

```sh
kubectl --kubeconfig ./lab.config get storageclass local-path
```

StorageClass 是集群提供存储的方式。刚建好集群时，如果只报 `local-path` 的 `NotFound`，稍等再查同一条；几分钟后仍未出现或遇到其他错误就停。看到 `local-path`、供应器 `rancher.io/local-path`。记下 VOLUMEBINDINGMODE 和 RECLAIMPOLICY。标准 K3s 的这个类通常显示 WaitForFirstConsumer 和 Delete：等第一个要用卷的 Pod 参与调度后才选节点建卷；以后删除存储申请时，供应器也会回收卷。

在 Mac 用纯文本编辑器把下列 **YAML 数据**保存到刚才目录的 `workload.yaml`。PVC 是存储申请，Deployment 要求维持一个 Pod，Service 给匹配标签的 Pod 一个集群内部网络入口。沿着 `/workspace → files → notebook` 可以从挂载目录找到 PVC。

```yaml
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: notebook
  namespace: nap-file-lab
spec:
  storageClassName: local-path
  accessModes: [ReadWriteOnce]
  resources:
    requests:
      storage: 64Mi
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: writer
  namespace: nap-file-lab
spec:
  replicas: 1
  selector:
    matchLabels: {app: nap-file-writer}
  template:
    metadata:
      labels: {app: nap-file-writer}
    spec:
      containers:
        - name: writer
          image: nginx:stable-alpine
          volumeMounts:
            - name: files
              mountPath: /workspace
      volumes:
        - name: files
          persistentVolumeClaim:
            claimName: notebook
---
apiVersion: v1
kind: Service
metadata:
  name: writer
  namespace: nap-file-lab
spec:
  type: ClusterIP
  selector: {app: nap-file-writer}
  ports:
    - port: 80
      targetPort: 80
```

```sh
kubectl --kubeconfig ./lab.config -n nap-file-lab create -f ./workload.yaml
```

必须看到 notebook、writer Deployment、writer Service 各自的 `created`。任一失败就停，前面几项可能已经创建，不要重跑或用 apply 接管。

```sh
kubectl --kubeconfig ./lab.config -n nap-file-lab get pvc notebook -o custom-columns=NAME:.metadata.name,UID:.metadata.uid,PHASE:.status.phase,PV:.spec.volumeName,CLASS:.spec.storageClassName,MODE:.spec.accessModes
```

只看 notebook。一开始可能 Pending，尤其是 WaitForFirstConsumer，也可能第一次看就已经 Bound。三个对象都已提交，可以重看；**Bound、PV 名非空、local-path、ReadWriteOnce 全部出现**才记下 PVC UID 和 PV 名继续。UID 标识这一代对象，PV 是实际绑定的卷。

```sh
kubectl --kubeconfig ./lab.config -n nap-file-lab get deployment writer
```

等 READY 为 1/1。

```sh
kubectl --kubeconfig ./lab.config -n nap-file-lab get service writer -o wide
```

看到 ClusterIP、有地址、端口 80、SELECTOR 为 `app=nap-file-writer` 才继续。

```sh
kubectl --kubeconfig ./lab.config -n nap-file-lab get pods -l app=nap-file-writer -o 'custom-columns=NAME:.metadata.name,UID:.metadata.uid,READY:.status.conditions[?(@.type=="Ready")].status,ENDING:.metadata.deletionTimestamp,CLAIM:.spec.volumes[?(@.name=="files")].persistentVolumeClaim.claimName,NODE:.spec.nodeName'
```

只应有一行，READY=True、ENDING 为空或 <none>、CLAIM=notebook，节点是上面的实验节点。抄下完整 NAME 和 UID，在后文把 `OLD_POD` 替换成这个真实名字。没有唯一结果就停。

### 旧 Pod 给新 Pod 留一张署名的纸条

```sh
kubectl --kubeconfig ./lab.config -n nap-file-lab exec -it OLD_POD -- sh
```

看到容器的 shell 提示符才继续。命令从 Mac 发出，接下来三条在 **旧 Pod 内**运行。先在卷里申请一个全新的标记目录，避免覆盖任何文件。

```sh
mktemp -d /workspace/note.XXXXXX
```

抄下输出的完整路径。以下所有 `NOTE_DIR` 都手动换成这个路径（包括开头的斜杠）。

```sh
hostname > NOTE_DIR/from.txt
```

成功无输出才继续。写入的正文是这个 Pod 自己的主机名。

```sh
cat NOTE_DIR/from.txt
```

正文应恰好是 OLD_POD 的真实名字。记下正文和完整文件路径。按 Ctrl-D 退出容器，看到原来的 **Mac 提示符**才继续。

### 只换一个 Pod，再读同一个路径

先在 Mac **重做上面的 Pod 查询**。确认仍只有刚记下的全名和 UID，已经 Ready，挂载 notebook。现在请自己确认：这是本次新建且仅供自己使用的集群和 namespace，愿意中断这个实验 Pod。删除的范围只有下面点名的 Pod；平台系统 Pod、Deployment、Service、PVC 都不在目标内。有任何一项不符就停。

```sh
kubectl --kubeconfig ./lab.config -n nap-file-lab delete pod OLD_POD
```

看到刚才完整名字的 Pod 已删除。只执行一次；结果不明就先观察。Deployment 通过 ReplicaSet（负责保持副本数的控制器）补出一个 Pod。

```sh
kubectl --kubeconfig ./lab.config -n nap-file-lab get pods -l app=nap-file-writer -o 'custom-columns=NAME:.metadata.name,UID:.metadata.uid,READY:.status.conditions[?(@.type=="Ready")].status,ENDING:.metadata.deletionTimestamp,CLAIM:.spec.volumes[?(@.name=="files")].persistentVolumeClaim.claimName,NODE:.spec.nodeName'
```

等旧行消失，只剩一个**新 UID**，READY=True、没有终止时间，仍在同一节点并引用 notebook。把新行全名记为 `NEW_POD`，并记下它的完整 UID。接着查看它引用的存储。

```sh
kubectl --kubeconfig ./lab.config -n nap-file-lab get pvc notebook -o custom-columns=NAME:.metadata.name,UID:.metadata.uid,PHASE:.status.phase,PV:.spec.volumeName,CLASS:.spec.storageClassName,MODE:.spec.accessModes
```

确认 PVC UID、Bound 状态和 PV 名与写入前一致，才用新 Pod 读文件。

```sh
kubectl --kubeconfig ./lab.config -n nap-file-lab exec NEW_POD -- cat NOTE_DIR/from.txt
```

在 Mac 输入，`cat` 在点名的新 Pod 里运行。**只有读出旧 Pod 的完整名字才算通过。** 新 UID 说明读写者换了一代；原 PVC UID、原 PV 和同一条正文说明文件随卷保留了下来。

这次只换了工作负载，节点一直在。ReadWriteOnce（RWO）允许一个节点以读写方式挂载卷；这个结果不能证明多个节点可同时读写（RWX）。本课 local-path 把文件放在 K3s 节点的本地存储。节点暂时离线时卷可能不可访问，节点存储或 Mac 磁盘损坏可能丢数据。删除本课的 k3d 集群会移除节点容器，不能靠新建同名集群取回纸条。

### 留用或结束本地实验

想保留就到此停手，留下集群、实验目录和记录。要在新终端查看，回到原实验目录，继续用显式的 `--kubeconfig ./lab.config`。不要从创建步骤重来。

只有打算删除整个实验集群时才需要下面的核对。k3d 会按名字删除集群，里面的应用和本地卷都会一起消失。先确认集群仍由你独占，没有加入其他工作负载，文件也可以丢弃。

```sh
pwd
```

输出须与笔记里的实验目录完整路径一致。在这里用前面的节点、Pod、PVC 查询核对实验节点名、新 Pod 的 UID 和原 PVC 的 UID。再用**创建时记下的 socket** 查同名节点容器。清理时不要重新从当前 context 取地址。

```sh
env -u DOCKER_CONTEXT DOCKER_HOST='unix:///LAB_SOCKET' docker container inspect --format '{{.Id}}' k3d-nap-pod-lab-server-0
```

把这行输出与创建后抄下的 64 个字符 逐位核对。缺少原始记录、连不上、查询报错或任何一项不符，都停在这里，保留集群。全部相符才执行下一条；其中的 `KUBECONFIG` 让 k3d 在实验文件里清理连接记录。

```sh
env -u DOCKER_CONTEXT DOCKER_HOST='unix:///LAB_SOCKET' KUBECONFIG="$PWD/lab.config" k3d cluster delete nap-pod-lab
```

看到指定集群删除成功才检查结果。

```sh
env -u DOCKER_CONTEXT DOCKER_HOST='unix:///LAB_SOCKET' k3d cluster list
```

列表成功且没有 nap-pod-lab 即完成。本机的清单和配置文件可自行从 Finder 移到废纸篓，只选本次新建的目录。

## 第二部分 · 原语实验不是 NAP 实测

刚才要求维持一个 Pod 的是你的 YAML。k3d 本身不附送 NAP。以下推演来自 `../agent-platform` 的固定提交 `21a74767b29e61eec7f430d1ac76b4b4ffdad9e8`，范围是**内置环境、关闭自动伸缩、单副本 static workload**。

在 NAP，所有者在页面上操作的是工作区。控制面（CP）记录这个工作区应当运行还是停止，以及所需配置的版本。runner 读取这份期望，比较现场状态，调用 Kubernetes provider；由 provider 创建 RWO PVC、带标签选择器的 ClusterIP Service 和引用该 PVC 的 Deployment。agent 容器把卷挂到 `/workspace`。这就是在 NAP 文件面板选择「本地」来验证纸条的原因。[资源创建](https://github.com/neutree-ai/agent-platform/blob/21a74767b29e61eec7f430d1ac76b4b4ffdad9e8/internal/k8s-provider/static-workload.ts#L108-L147) · [agent 挂载](https://github.com/neutree-ai/agent-platform/blob/21a74767b29e61eec7f430d1ac76b4b4ffdad9e8/internal/k8s-provider/workspace-spec.ts#L114-L128)

| 等待收敛后的时刻 | Deployment / Pod | Service | PVC 和文件 |
|---|---|---|---|
| A 首次运行 | Deployment 1/1，唯一 Pod Ready。记录两者和控制该 Pod 的 ReplicaSet 的全名、UID | 记录名称、UID、IP，选择器匹配该 Pod | 记录 Bound 的 PVC 名、UID、PV。在本地盘根目录新建唯一文件，保存、关闭、刷新重开并记下正文 |
| B 仅替换该 Pod | Deployment 与 ReplicaSet 名称、UID 均沿用 A；一个新 UID 的 Pod Ready | 同名、同 UID、同 IP | 同 PVC UID、同 PV，刷新读回 A 的正文 |
| C 所有者停止，页面 stopped | 原 Deployment 同 UID，期望副本为 0，就绪数为 0 或空；Pod 完全消失 | 已删除，按该工作区 ID 查询为空 | 原 PVC 仍 Bound，UID 和 PV 不变。此时不打开文件 |
| D 从完整 C 由所有者启动，页面 running | Deployment 同名**新 UID**，恢复 1/1；唯一就绪 Pod 的 UID 也已改变，控制链指向新 Deployment | 同名新 UID，选择器匹配新 Pod，IP 可同可变 | 从 A 起同一 PVC UID、同一 PV，再刷新读回同一文件原文 |

为什么 D 连 Deployment 的 UID 都变了？停止时 CP 中断会话，记录期望 stopped 并撤销工作区 token。runner 将已有 Deployment 缩到 0，再删除 Service。完整停稳后，所有者启动已有实例，CP 强制提高配置版本并记录期望 running。runner 优先处理版本变化，走 `apply`：补回 Service，删除再同名创建 Deployment，沿用 PVC。直接读 provider 的 `start()` 只会看到扩到一副本和修复 Service，会漏掉这条所有者启动路径。[CP 停止](https://github.com/neutree-ai/agent-platform/blob/21a74767b29e61eec7f430d1ac76b4b4ffdad9e8/control-plane/src/services/workspace-lifecycle.ts#L14-L31) · [CP 启动条件](https://github.com/neutree-ai/agent-platform/blob/21a74767b29e61eec7f430d1ac76b4b4ffdad9e8/control-plane/src/services/workspace-reconcile.ts#L114-L167) · [runner 分支顺序](https://github.com/neutree-ai/agent-platform/blob/21a74767b29e61eec7f430d1ac76b4b4ffdad9e8/internal/env-runner-core/reconcile.ts#L168-L210) · [已有实例的 apply 和 stop](https://github.com/neutree-ai/agent-platform/blob/21a74767b29e61eec7f430d1ac76b4b4ffdad9e8/internal/k8s-provider/static-workload.ts#L197-L234)

**以后要从页面验证**，需另有实际部署并可用的 NAP 环境。固定版 self-host 说明区分裸 Linux 主机与已有 Kubernetes 集群；后者需要可达主机地址和 RWX 后端等条件。裸机一键安装的目标是 Linux。远端 runner、多节点共享盘和平台部署都可以留到后续课程。[固定版安装入口与前提](https://github.com/neutree-ai/agent-platform/blob/21a74767b29e61eec7f430d1ac76b4b4ffdad9e8/self-host/README.md#L26-L69)

在该环境核实版本、CP 与内置 runner 已就绪，有可用 agent、提供方、所有者账号和相应的资源查看权限。只新建本人独占、可中断的空白测试工作区，选择内置环境，关闭自动伸缩；在设置中关闭并保存自动启动，排除会话和计划触发。记下页面工作区 ID 和对应工作负载 namespace。每个运行阶段用该 namespace 和 `component=workspace,workspace-id=<完整ID>` 定位唯一对象，核对 Pod → ReplicaSet → Deployment 的控制者名称与 UID，以及实际 agent 的 `/workspace` → PVC → PV。读文件前后应是同一就绪 Pod。B 仅作比较，实际操作需另获中断授权并能按原 Pod UID 限定删除；可以直接从 A 做 C。C、D 分别用同一所有者「设置」标题栏的停止、启动，C 的四类对象全部符合再点启动。查询错误不能记作对象消失。只有实际页面、对象读数与正文均符合，才能把相应行记作 NAP 实测结果。[工作区标签](https://github.com/neutree-ai/agent-platform/blob/21a74767b29e61eec7f430d1ac76b4b4ffdad9e8/internal/k8s-provider/support.ts#L29-L41) · [设置页按钮](https://github.com/neutree-ai/agent-platform/blob/21a74767b29e61eec7f430d1ac76b4b4ffdad9e8/web/src/components/workspace/WorkspaceSettingsPanel.tsx#L1141-L1165)
