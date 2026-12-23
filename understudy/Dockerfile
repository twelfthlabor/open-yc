# understudy in a container: every simulator plus the dashboard, for CI or a shared dev box.
FROM node:24-slim
WORKDIR /app
COPY package.json package-lock.json ./
# Dev dependencies stay: the dashboard build needs Vite, and the Modal simulator reads its
# message definitions from the `modal` package.
RUN npm ci
COPY . .
RUN npm run build
# Dashboard on 4010, simulators on 4011 to 4033.
EXPOSE 4010-4033
# 0.0.0.0 so the published ports are reachable; listening beyond loopback turns off the Host check.
CMD ["node", "src/cli.ts", "run", "--host", "0.0.0.0"]
