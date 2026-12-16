# GA in one container: the store, the daily sync and the gateway (deploy/render/start.sh); the record lives on the disk at /data.
FROM node:26.13.0-alpine
WORKDIR /ga
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY . .
RUN mkdir -p /data && chown node:node /data
USER node
ENV GA_DATA=/data TZ=UTC
EXPOSE 8110
CMD ["sh", "deploy/render/start.sh"]
