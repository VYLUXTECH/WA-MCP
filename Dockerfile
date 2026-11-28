# VYLUX WA-MCP — WhatsApp MCP server (Baileys)
FROM node:20-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY pair-page ./pair-page
ENV WA_SESSION_DIR=/data/session
VOLUME /data
EXPOSE 3930
CMD ["node", "src/index.js"]
