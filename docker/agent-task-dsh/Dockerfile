FROM node:24-bookworm-slim AS build

WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --ignore-scripts
COPY src ./src
RUN npm run build && npm prune --omit=dev --ignore-scripts

FROM node:24-bookworm-slim AS runtime

WORKDIR /app
RUN apt-get update \
    && apt-get install -y --no-install-recommends bubblewrap ca-certificates curl git python-is-python3 \
    && rm -rf /var/lib/apt/lists/*
COPY --from=build /app/package.json ./
COPY --from=build /app/dist ./dist
COPY docker/agent-task-dsh/prune-runtime.mjs ./prune-runtime.mjs
# 复制和裁剪必须在同一层完成，否则被删依赖仍占用下层镜像体积。
RUN --mount=type=bind,from=build,source=/app/node_modules,target=/build-node_modules \
    cp -a /build-node_modules ./node_modules \
    && node ./prune-runtime.mjs \
    && rm ./prune-runtime.mjs

FROM runtime AS service

EXPOSE 8000
ENTRYPOINT ["node", "dist/service/server.js"]

# 控制器只依赖 Node、yaml 和 Docker CLI，不继承 DSH 执行环境。
FROM node:24-bookworm-slim AS control

WORKDIR /app
RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*
COPY --from=docker:28-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=build /app/package.json ./
COPY --from=build /app/dist/task-api ./dist/task-api
COPY --from=build /app/dist/bearer-token.js ./dist/bearer-token.js
COPY --from=build /app/dist/task/config.js ./dist/task/config.js
COPY --from=build /app/node_modules/yaml ./node_modules/yaml
RUN node --input-type=module -e "await import('./dist/task-api/server.js')" \
    && docker --version
EXPOSE 8001
ENTRYPOINT ["node", "dist/task-api/server.js"]

FROM runtime AS task-base

RUN mkdir -p -m 0700 /run/diagent
LABEL org.hqit.diagent.task-tool-selection="1"
LABEL org.hqit.diagent.task-model-refresh="1"
LABEL org.hqit.diagent.model-socket="1"
LABEL org.hqit.diagent.task-subagents="1"
LABEL org.hqit.diagent.task-subagent-resources="1"
LABEL org.hqit.diagent.host-tools="1"
LABEL org.hqit.diagent.custom-skills="1"
ENTRYPOINT ["node", "--disable-sigusr1", "dist/task/main.js"]

# 下游兼容别名，继承任务入口、私有目录和完整能力标签。
FROM task-base AS office-task
