# Build from the project root:  docker build -f deploy/server.Dockerfile -t tinyasr-server .
FROM node:22-alpine
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000
WORKDIR /app
COPY server/package.json server/package-lock.json server/
RUN cd server && npm ci --omit=dev
COPY server/*.mjs server/
COPY server/public/ server/public/
COPY web/tinyasr.wasm web/tinyasr-relaxed.wasm web/
COPY models/ models/
COPY LICENSE ./
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s CMD wget -qO- http://127.0.0.1:3000/health || exit 1
CMD ["node", "server/server.mjs"]
