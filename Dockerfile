# ConnorGo (the TypeScript version) in a container: the same app the installers ship.
FROM node:22-slim AS build
WORKDIR /src
COPY pyproject.toml LICENSE ./
COPY connorgo/static connorgo/static
COPY ts ts
RUN cd ts && npm ci --workspace packages/core --workspace packages/desktop --include-workspace-root && npm run bundle \
    && rm build/app/.connorgo-app          # a container updates by pulling a new image, not by itself

FROM node:22-slim
COPY --from=build /src/ts/build/app /app
RUN mkdir /data && chown node:node /data
# Inside the container ConnorGo listens on all interfaces; publish the port to localhost only (see README).
ENV CONNORGO_HOST=0.0.0.0 CONNORGO_PORT=8101 CONNORGO_HOME=/data
VOLUME /data
EXPOSE 8101
USER node
CMD ["node", "/app/connorgo.js", "serve"]
