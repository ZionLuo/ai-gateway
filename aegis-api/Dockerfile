# 只读防御模型增强层：Node 标准库实现，无第三方依赖
FROM docker.m.daocloud.io/library/node:22-alpine

WORKDIR /app
ENV NODE_ENV=production

COPY log-review/analyzer.js ./log-review/analyzer.js
COPY log-review/review.js ./log-review/review.js
COPY aegis-api/engine.cjs ./aegis-api/engine.cjs
COPY aegis-api/security-tools.cjs ./aegis-api/security-tools.cjs
COPY aegis-api/security-check.cjs ./aegis-api/security-check.cjs
COPY aegis-api/security-service.cjs ./aegis-api/security-service.cjs
COPY aegis-api/server.cjs ./aegis-api/server.cjs

ENV AEGIS_HOST=0.0.0.0
ENV AEGIS_PORT=8789
EXPOSE 8789

CMD ["node", "aegis-api/server.cjs"]