# 与 aegis-api 一致：Node 标准库实现、无第三方依赖，使用同一镜像源
FROM docker.m.daocloud.io/library/node:22-alpine

WORKDIR /app
ENV NODE_ENV=production \
    PORT=8787 \
    HOST=0.0.0.0 \
    TRANSLATE_TO=Chinese

COPY server.mjs ./

EXPOSE 8787
CMD ["node", "server.mjs"]
