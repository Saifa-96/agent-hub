FROM node:26.13.1-bookworm-slim AS build
WORKDIR /app
ENV CI=true
COPY control-plane/package.json ./
RUN npm install --no-audit --no-fund
WORKDIR /app/control-plane
COPY control-plane/package.json control-plane/tsconfig.json ./
COPY control-plane/src/ ./src/
COPY control-plane/migrations/ ./migrations/
COPY internal/types/api.ts ../internal/types/
RUN npm run build

FROM build AS production-deps
WORKDIR /app
RUN npm prune --omit=dev --no-audit --no-fund

FROM node:26.13.1-bookworm-slim
ENV NODE_ENV=production PORT=3000
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=production-deps /app/node_modules/ ./node_modules/
COPY --from=build /app/control-plane/dist/ ./dist/
USER node
EXPOSE 3000
CMD ["node", "dist/control-plane/src/index.js"]
