# pi 镜像

对话链路与会话恢复见 [pi-agent 中文源码导读](../../docs/pi-agent.md)。

从仓库根目录构建。根 build context 仅供 pi 使用共享 pnpm 锁、workspace 配置及 `internal/types`。Dockerfile 旁的 ignore 文件限定构建输入。前端独立在宿主运行。

```sh
docker build -f agents/pi/Dockerfile -t agent-hub/pi .
```

先在当前 shell 导出 `PI_API_KEY`。可选的 `PI_MODEL_PROVIDER` 默认为 anthropic，省略 `PI_MODEL_ID` 时选用该提供商的首个可用模型。

```sh
docker run --rm --init -p 127.0.0.1:3001:3001 -v pi-workspace:/workspace \
  -e PI_API_KEY -e PI_MODEL_PROVIDER -e PI_MODEL_ID agent-hub/pi
```

用 `curl -fsS http://127.0.0.1:3001/health` 检查启动。容器以 node 用户在 `/workspace` 工作；新命名卷从镜像继承目录及所有权。HOME 位于 `/workspace/.home`，pi 在其下的 `.pi/agent` 保存原生会话。下次运行时复用同名卷和 cwd 即可按 ID 续聊。
