FROM node:20-alpine
WORKDIR /app
COPY package.json server.js admin.js ./
RUN mkdir -p /data && chown node:node /data
COPY public ./public
ENV NODE_ENV=production PORT=3000
EXPOSE 3000
USER node
CMD ["node", "server.js"]
