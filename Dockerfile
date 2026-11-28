FROM node:22-alpine AS web
WORKDIR /web
COPY web/package.json ./
RUN npm install
COPY web/ ./
RUN npm run build

FROM node:22-alpine
WORKDIR /app
COPY api/package.json ./
RUN npm install --omit=dev
COPY api/src ./src
COPY db/schema.sql ./schema.sql
COPY --from=web /web/dist ./public
CMD ["node", "src/server.js"]
