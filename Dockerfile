FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN apk add --no-cache python3 make g++ && npm ci --omit=dev

FROM node:22-alpine
ENV NODE_ENV=production TZ=Europe/Istanbul
WORKDIR /app
RUN apk upgrade --no-cache && npm install -g npm@latest
COPY --from=build /app/node_modules ./node_modules
COPY package.json package-lock.json ./
COPY src ./src
RUN mkdir -p /app/data && chown -R node:node /app
USER node
EXPOSE 8585
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD wget -qO- http://127.0.0.1:8585/api/health || exit 1
CMD ["node", "src/server.js"]
