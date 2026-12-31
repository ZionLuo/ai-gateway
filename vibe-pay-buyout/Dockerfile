FROM docker.m.daocloud.io/library/node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY server.cjs ./server.cjs
ENV VIBE_PAY_PORT=8795
EXPOSE 8795
CMD ["node","server.cjs"]