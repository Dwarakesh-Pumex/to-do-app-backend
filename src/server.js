
require("dotenv").config();

const { loadConfig, assertRuntimeConfig } = require("./config");

// Build the database URL before PrismaClient is initialized.
const config = loadConfig();
assertRuntimeConfig(config);

// Prisma reads DATABASE_URL from process.env.
process.env.DATABASE_URL = config.databaseUrl;

// Import Prisma only after DATABASE_URL is available.
const prisma = require("./prisma");
const { createApp } = require("./app");

async function start() {
  console.log("Secrets Manager verification:", {
    apiKeyLoaded: Boolean(process.env.API_KEY),
    environment: process.env.ENVIRONMENT,
  });

  await prisma.$connect();

  const app = createApp({ prisma, config });

  const server = app.listen(config.port, "0.0.0.0", () => {
    console.log(
      `TaskFlow API listening on 0.0.0.0:${config.port} (${config.nodeEnv})`
    );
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
