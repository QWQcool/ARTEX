FROM node:24-bookworm-slim AS build
WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm ci

COPY web/package.json web/package-lock.json* ./web/
RUN npm --prefix web ci

COPY tsconfig.json ./
COPY server ./server
COPY web ./web
RUN npm run build

FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production \
    FLEET_HOST=0.0.0.0 \
    FLEET_PORT=9090 \
    FLEET_DATA_DIR=/app/data

COPY package.json package-lock.json* ./
RUN npm ci --omit=dev

COPY --from=build /app/dist ./dist
COPY --from=build /app/web/dist ./web/dist

VOLUME ["/app/data"]
EXPOSE 9090

CMD ["node", "dist/server/index.js"]
