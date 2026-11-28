# Public "try it" demo server. Build: docker build -t attic-demo . 
FROM oven/bun:1
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production
COPY src ./src
ENV ATTIC_DEMO=1 ATTIC_TRUST_PROXY=1 PORT=3000
EXPOSE 3000
CMD ["bun", "src/index.ts"]
