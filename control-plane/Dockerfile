FROM node:26.13.1-bookworm-slim AS build
WORKDIR /app
ENV CI=true
COPY package.json ./
RUN npm install --no-audit --no-fund
COPY tsconfig.json ./
COPY src/ ./src/
RUN npm run build && npm prune --omit=dev --no-audit --no-fund

FROM node:26.13.1-bookworm-slim
ENV NODE_ENV=production PORT=3000
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules/ ./node_modules/
COPY --from=build /app/dist/ ./dist/
COPY migrations/ ./migrations/
USER node
EXPOSE 3000
CMD ["node", "dist/index.js"]
