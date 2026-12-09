FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production
# Claude Code CLI, used for meal estimates when CLAUDE_CODE_OAUTH_TOKEN is set.
RUN npm install -g @anthropic-ai/claude-code --no-audit --no-fund && apt-get update \
  && apt-get install -y --no-install-recommends wget ca-certificates && rm -rf /var/lib/apt/lists/*
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY src ./src
COPY public ./public
RUN mkdir -p /app/data /app/downloads && chown -R node:node /app/data /app/downloads
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:3000/api/health || exit 1
CMD ["node", "--disable-warning=ExperimentalWarning", "src/server.js"]
