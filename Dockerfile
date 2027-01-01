FROM node:24.24.0-alpine AS builder

LABEL maintainer="Nightscout Contributors"

WORKDIR /opt/app

# Copy only the files needed to install dependencies and build the webpack bundle.
COPY package.json package-lock.json .babelrc .browserslistrc ./
COPY bundle/ ./bundle/
COPY webpack/ ./webpack/
COPY bin/generateRandomString.js bin/postinstall.js ./bin/
COPY lib/ ./lib/
COPY static/ ./static/
COPY views/ ./views/
COPY translations/ ./translations/
COPY server.js ./

# Install the full dependency tree, run the existing postinstall bundle build,
# then prune dev-only packages before copying artifacts into the runtime image.
RUN npm ci --include=dev --cache /tmp/empty-cache --omit=optional --force && \
  npm prune --omit=dev --omit=optional --ignore-scripts && \
  rm -rf /tmp/*

FROM node:24.24.0-alpine AS runtime

LABEL maintainer="Nightscout Contributors"

ENV NODE_ENV=production

WORKDIR /opt/app

# The runtime starts Node directly. Keep npm and its dependency tree in the
# builder rather than shipping an unused package manager in the final image.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx

COPY --chown=node:node package.json package-lock.json ./
COPY --chown=node:node lib/ ./lib/
COPY --chown=node:node migrations/ ./migrations/
COPY --chown=node:node static/ ./static/
COPY --chown=node:node views/ ./views/
COPY --chown=node:node translations/ ./translations/
COPY --chown=node:node server.js ./
COPY --chown=node:node bin/nightscout.js ./bin/
# seal-devicestatus.js: the multitenant device-status seal job, which the
# deployment runs on a schedule as `node scripts/seal-devicestatus.js`.
COPY --chown=node:node scripts/diagnose-data.js scripts/treatment-history.js scripts/seal-devicestatus.js ./scripts/
# The log and README name this tool when stored records share an identifier.
COPY --chown=node:node tools/identifier-duplicates.js ./tools/
COPY --chown=node:node --from=builder /opt/app/node_modules ./node_modules

# `nightscout <command>` from `docker exec`, e.g. `nightscout version`.
RUN ln -s /opt/app/bin/nightscout.js /usr/local/bin/nightscout

USER node
EXPOSE 1337

# One executable dispatches subcommands (D21). `nightscout single` is the
# server the previous CMD, `node lib/server/server.js`, started, in the same
# process. The entrypoint stays the node image's docker-entrypoint.sh, so an
# explicit command (`docker run <image> node lib/server/server.js`, `sh`,
# `env`) is exec'd as it always was: no second process, same output.
#
# No HEALTHCHECK: a site that boots with errors keeps serving its error page,
# which tells the owner what to fix. A failing health check would let swarm or
# an autoheal container restart it in a loop, and a restart does not fix a
# configuration error. An operator who wants one can add
# `nightscout healthcheck` to their compose file.
CMD ["nightscout", "single"]
