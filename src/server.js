require("dotenv").config();
const { createApp } = require("./app");
const prisma = require("./prisma");
const { loadConfig, assertRuntimeConfig } = require("./config");

async function start() {
  const config = loadConfig();
  assertRuntimeConfig(config);
  console.log("Secrets Manager verification:", {
    apiKeyLoaded: Boolean(process.env.API_KEY),
    environment: process.env.ENVIRONMENT,
  });
  await prisma.$connect();
  const app = createApp({ prisma, config });
  const server = app.listen(config.port, "0.0.0.0", () => {
    console.log(`TaskFlow API listening on 0.0.0.0:${config.port} (${config.nodeEnv})`);
  });

  let closing = false;
  const shutdown = (signal) => {
    if (closing) return;
    closing = true;
    console.log(`${signal} received; shutting down TaskFlow API`);
    server.close(async () => {
      await prisma.$disconnect();
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10000).unref();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

if (require.main === module) {
  start().catch((error) => {
    console.error("TaskFlow API failed to start:", error.message);
    process.exit(1);
  });
}

module.exports = { start };
