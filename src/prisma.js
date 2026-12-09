const { PrismaClient } = require("@prisma/client");

if (process.env.NODE_ENV === "test" && !process.env.DATABASE_URL && process.env.TEST_DATABASE_URL) {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
}

const prisma = new PrismaClient();

module.exports = prisma;
