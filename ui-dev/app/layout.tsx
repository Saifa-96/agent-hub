import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
    title: "agent-hub ui-dev",
    description: "Event stream test client for agent-pi",
};

export default function RootLayout({
    children,
}: {
    children: React.ReactNode;
}) {
    return (
        <html lang="zh-CN" className="h-full antialiased">
            <body className="min-h-full flex flex-col">{children}</body>
        </html>
    );
}
