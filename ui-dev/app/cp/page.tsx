"use client";

import Link from "next/link";
import { useRef, useState } from "react";
import { Button, Input } from "shadcn-ui-lib/ui";

type Method = "POST" | "GET";

type Result = { status?: number; body: string };

export default function WorkspaceDebugger() {
    const [token, setToken] = useState("");
    const [name, setName] = useState("笔记本");
    const [search, setSearch] = useState("");
    const [busy, setBusy] = useState<Method | null>(null);
    const [results, setResults] = useState<Partial<Record<Method, Result>>>({});
    const pending = useRef(false);

    async function request(method: Method) {
        if (pending.current) return;
        pending.current = true;
        setBusy(method);
        const headers = new Headers({ Accept: "application/json" });
        if (token.trim())
            headers.set("Authorization", `Bearer ${token.trim()}`);
        if (method === "POST") headers.set("Content-Type", "application/json");
        const query =
            method === "GET" && search
                ? `?${new URLSearchParams({ search })}`
                : "";
        let result: Result;
        try {
            const response = await fetch(`/cp-api/workspaces${query}`, {
                method,
                headers,
                body: method === "POST" ? JSON.stringify({ name }) : undefined,
                cache: "no-store",
                signal: AbortSignal.timeout(15000),
            });
            const body = response.headers
                .get("content-type")
                ?.includes("application/json")
                ? JSON.stringify(await response.json(), null, 2)
                : "响应不是 CP 的 JSON。请检查 3000 端口上的控制面，以及 ui-dev 的代理是否已生效。";
            result = { status: response.status, body };
        } catch {
            result = {
                body:
                    method === "POST"
                        ? "未收到创建结果。请先查询列表确认是否已经创建，不要直接重复提交。"
                        : "未收到查询结果。请检查 CP 和数据库是否就绪。",
            };
        } finally {
            pending.current = false;
            setBusy(null);
        }
        setResults((previous) => ({ ...previous, [method]: result }));
    }

    return (
        <main className="mx-auto flex max-w-3xl flex-col gap-5 p-6">
            <Link href="/" className="text-sm underline">
                ← 返回 pi 对话
            </Link>
            <header>
                <h1 className="text-2xl font-semibold">控制面 · 工作区实验</h1>
                <p>这个页面只调用 CP，不会向 pi 发消息，也不会启动 Pod。</p>
            </header>
            <section className="grid gap-2 rounded-lg border p-4">
                <label htmlFor="cp-token" className="font-medium">
                    本地测试用户的 Bearer JWT
                </label>
                <Input
                    id="cp-token"
                    type="password"
                    autoComplete="off"
                    spellCheck={false}
                    value={token}
                    disabled={busy !== null}
                    placeholder="仅粘贴 token，不要带 Bearer 前缀"
                    onChange={(e) => {
                        setToken(e.target.value);
                        setResults({});
                        setSearch("");
                    }}
                />
                <small>
                    只保存在当前页面内存中，不要输入 JWT_SECRET
                    或模型密钥。留空点查询，可验证 401。
                </small>
            </section>
            <section className="grid gap-2 rounded-lg border p-4">
                <h2 className="text-lg font-semibold">① 创建工作区</h2>
                <label htmlFor="cp-name">工作区名称</label>
                <Input
                    id="cp-name"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    disabled={busy !== null}
                />
                <Button
                    onClick={() => request("POST")}
                    disabled={busy !== null}
                >
                    {busy === "POST"
                        ? "创建中…"
                        : "创建 · POST /api/workspaces"}
                </Button>
                <small>
                    201 表示工作区已创建并写入运行期望。记下 id；starting
                    是业务状态，不表示 Agent 已就绪。
                </small>
                <ResponseView result={results.POST} />
            </section>
            <section className="grid gap-2 rounded-lg border p-4">
                <h2 className="text-lg font-semibold">
                    ② 查询当前用户的工作区
                </h2>
                <label htmlFor="cp-search">按名称搜索（可留空）</label>
                <Input
                    id="cp-search"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    disabled={busy !== null}
                />
                <Button onClick={() => request("GET")} disabled={busy !== null}>
                    {busy === "GET" ? "查询中…" : "查询 · GET /api/workspaces"}
                </Button>
                <small>
                    用同一用户查询，核对刚才的
                    id；再换另一位用户，列表中不应出现这个 id。此接口不返回
                    placement 的观测版本。
                </small>
                <ResponseView result={results.GET} />
            </section>
        </main>
    );
}

function ResponseView({ result }: { result?: Result }) {
    if (!result) return null;
    return (
        <div aria-live="polite" className="grid gap-1">
            <strong>
                {result.status === undefined
                    ? "请求未完成"
                    : `HTTP ${result.status}`}
            </strong>
            <pre className="overflow-auto rounded bg-muted p-3 text-sm">
                {result.body}
            </pre>
        </div>
    );
}
