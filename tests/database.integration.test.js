const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { PrismaClient } = require("@prisma/client");

require("dotenv").config({ path: path.join(__dirname, "../.env.test") });
const testUrl = process.env.TEST_DATABASE_URL;

test("connects only to the configured test database", { skip: !testUrl }, async () => {
  const databaseName = new URL(testUrl).pathname.replace(/^\//, "");
  assert.match(databaseName, /(^|[_-])test([_-]|$)/i, "TEST_DATABASE_URL must point to a database with 'test' in its name");
  const prisma = new PrismaClient({ datasources: { db: { url: testUrl } } });
  try {
    await prisma.$connect();
    await prisma.$queryRaw`SELECT 1`;
  } finally {
    await prisma.$disconnect();
  }
});
