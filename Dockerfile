# LX → Subsonic 桥接服务
# 体积小、无第三方依赖：只依赖 Node 内置模块
FROM node:22-alpine

LABEL org.opencontainers.image.title="lx-subsonic-bridge" \
      org.opencontainers.image.description="把落雪（LX Music）音源脚本桥接为 Subsonic 兼容服务，供 TrackFerry 等调用" \
      org.opencontainers.image.source="https://github.com/NoJx98/lx-subsonic-bridge" \
      org.opencontainers.image.licenses="MIT"

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=4533 \
    LX_SOURCE_DIR=/app/sources \
    LOG_LEVEL=info \
    DEBUG_UI=1 \
    TZ=Asia/Shanghai

WORKDIR /app

# 只拷贝运行所需文件（音源脚本不打进镜像，由挂载目录提供）
COPY package.json server.mjs cli.mjs ./
COPY src ./src

# 运行身份与目录：sources 需要可写（调试台可增删脚本）
RUN mkdir -p /app/sources \
 && chown -R node:node /app \
 && chmod 755 /app/sources

USER node
EXPOSE 4533

# 健康检查：/health 返回 200
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||4533)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.mjs"]
