FROM node:26.13.1-bookworm-slim

WORKDIR /app
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY agents/pi/package.json agents/pi/
COPY internal/types/package.json internal/types/
RUN npm install -g "$(node -p 'require("./package.json").packageManager')" \
    && pnpm --filter @agent-hub/agent-pi... install --frozen-lockfile

COPY tsconfig.base.json ./
COPY agents/pi/tsconfig.json agents/pi/
COPY agents/pi/src/ agents/pi/src/
COPY internal/types/src/ internal/types/src/

RUN install -d -o node -g node -m 0700 /workspace /workspace/.home /workspace/.home/.pi /workspace/.home/.pi/agent
ENV WORKSPACE_DIR=/workspace \
    HOME=/workspace/.home \
    PI_CODING_AGENT_DIR=/workspace/.home/.pi/agent \
    TSX_TSCONFIG_PATH=/app/agents/pi/tsconfig.json
USER node
WORKDIR /workspace
CMD ["node", "--enable-source-maps", "--import", "/app/agents/pi/node_modules/tsx/dist/loader.mjs", "/app/agents/pi/src/index.ts"]
