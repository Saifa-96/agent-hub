import type { NextConfig } from "next";

const nextConfig: NextConfig = {
    /* config options here */
    cacheComponents: true,
    partialPrefetching: true,
    turbopack: {
        rules: {
            "*.css": {
                loaders: ["@tailwindcss/turbopack"],
                as: "*.css",
            },
        },
    },
    async rewrites() {
        return [
            {
                source: "/cp-api/workspaces",
                destination: "http://127.0.0.1:3000/api/workspaces",
            },
            {
                source: "/api/:path*",
                destination: "http://127.0.0.1:3001/:path*",
            },
        ];
    },
};

export default nextConfig;
