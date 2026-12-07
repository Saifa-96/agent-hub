/**
 * acp-adapter 的契约层（bridge contract）。
 *
 * 定义"服务器骨架（acp-server）"与"agent core 实现"之间的全部接口：
 * - AgentBridge：服务器对 core 下达的命令（下行）
 * - AcpSessionHandler：core 向服务器上报的事件（上行）
 *
 * 任何 agent core（pi、将来的其他 SDK 型 core）实现 AgentBridge 即可接入，
 * 服务器骨架零改动。core 的原生事件在 bridge 内部翻译成 ACP 的
 * SessionUpdate 方言后再回调 handler——所有 core 到这一层已说同一种话，
 * universal-events 的出口翻译器因此全平台只需一份。
 *
 * 注：本项目只支持 SDK 型 core（进程内），不 spawn CLI 子进程——
 * NAP 参考实现中的 AcpBridge 基类（ClientSideConnection + stdio）不在
 * 本项目范围内。
 */

import type { ChatImageAttachment } from "@agent-hub/types";
import type {
    McpServer,
    PromptResponse,
    RequestPermissionRequest,
    RequestPermissionResponse,
    SessionUpdate,
} from "@agentclientprotocol/sdk";

/** 会话的启动选项：工作目录 + 该会话可见的 MCP 服务器列表。 */
export interface SessionOptions {
    cwd?: string;
    mcpServers?: McpServer[];
}

/**
 * 上行回调：core 把会话内发生的事报告给服务器骨架。
 *
 * 服务器在每次 prompt 前用 registerHandler 挂上、turn 结束后
 * unregisterHandler 摘掉；事件经 universal-events 翻译后进入 SSE/ws 流。
 */
export interface AcpSessionHandler {
    /**
     * 会话更新事件（流式输出的本体）。
     * 值为 ACP 的 SessionUpdate 变体：agent_message_chunk / tool_call /
     * tool_call_update / plan / reasoning 等，按到达顺序即展示顺序。
     */
    onUpdate(update: SessionUpdate): void;

    /**
     * core 请求权限批准（如执行危险工具前）。
     * 返回用户（或策略）的选择；无交互能力的宿主可直接返回默认允许。
     */
    onPermissionRequest(
        params: RequestPermissionRequest,
    ): Promise<RequestPermissionResponse>;
}

/**
 * 下行契约：服务器骨架需要的全部 core 能力。
 *
 * 每个方法对应服务器骨架的一个明确调用点：
 * - start / destroy / isAlive      —— 进程生命周期与桥缓存治理
 * - createSession / loadSession    —— /chat 的新建会话 / 恢复会话两个分支
 * - registerHandler / unregisterHandler —— turn 开始前挂回调、结束后摘回调
 * - prompt / cancel                —— 一个 turn 的执行与中断
 * - waitForMcpReady                —— 首条 prompt 前等待 MCP 服务器就绪
 *
 * 用接口而非基类：core 的实现形态各异（进程内 SDK / 远程服务），
 * 服务器只依赖这组签名，不做任何实现假设。
 */
export interface AgentBridge {
    /** 桥就绪（进程内 SDK 型实现通常只需初始化注册表等轻量工作）。 */
    start(): Promise<void>;

    /**
     * 创建新会话，返回该 core 自己的会话 ID。
     * 注意：返回的 ID 未必等于服务器侧的 session ID（core 可以采纳或自铸），
     * 服务器以返回值为准记账。
     */
    createSession(opts?: SessionOptions): Promise<string>;

    /**
     * 恢复既有会话（从持久化状态）。失败必须抛错而非静默降级到新建——
     * 静默新建会把对话劈成两半（用户消息在旧会话、回复落在新会话）。
     */
    loadSession(sessionId: string, opts?: SessionOptions): Promise<string>;

    /**
     * 挂上行回调。注意时机：loadSession 期间 core 可能重放历史事件，
     * 不希望重放内容进入流的调用方应在此之后再注册。
     */
    registerHandler(sessionId: string, handler: AcpSessionHandler): void;

    /** 摘除回调（turn 结束）。重复调用应无副作用。 */
    unregisterHandler(sessionId: string): void;

    /**
     * 等待会话可见的 MCP 服务器完成启动（会话配置了 MCP 时，首条
     * prompt 前调用）。无 MCP 概念的实现直接 resolve 即可。
     */
    waitForMcpReady(timeoutMs?: number): Promise<void>;

    /**
     * 执行一个 turn：把用户消息交给 core，解析为最终结果。
     * 执行期间的流式事件通过 registerHandler 挂的 onUpdate 上报；
     * 返回的 PromptResponse.stopReason 宣告 turn 收场
     * （end_turn / cancelled / max_tokens…）。
     */
    prompt(
        sessionId: string,
        text: string,
        images?: ChatImageAttachment[],
    ): Promise<PromptResponse>;

    /**
     * 请求中断正在执行的 turn。core 应尽快让 prompt 的 Promise 以
     * cancelled 收场；无法应答的实现由服务器侧的宽限机制兜底
     * （宽限期后强制销毁桥）。
     */
    cancel(sessionId: string): Promise<void>;

    /**
     * 桥是否可用。注意这只是进程/连接级健康——"进程活着但会话中毒"
     * 的情况它看不见，服务器对复用桥的零产出失败另有重建逻辑。
     */
    isAlive(): boolean;

    /**
     * 销毁桥并释放资源（子进程、连接、内存）。销毁后本实例不可复用；
     * 会话的再次使用由服务器重新走工厂创建新桥。
     */
    destroy(): void;
}
