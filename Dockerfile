# The image tag must match the playwright version in package.json.
FROM mcr.microsoft.com/playwright:v1.66.0-noble

RUN apt-get update \
 && apt-get install -y --no-install-recommends build-essential python3 git \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g agent-browser

WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev
COPY server.mjs ./

RUN mkdir -p /workspace && chown -R pwuser:pwuser /workspace /app
USER pwuser
RUN agent-browser install

ENV PORT=8787 WORK_ROOT=/workspace
EXPOSE 8787
CMD ["node", "server.mjs"]
