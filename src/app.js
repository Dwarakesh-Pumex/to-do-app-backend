const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const cookieParser = require("cookie-parser");
const rateLimit = require("express-rate-limit");
const prismaDefault = require("./prisma");
const { loadConfig } = require("./config");
const { createStorage } = require("./storage");
const { createAuthenticate } = require("./auth-middleware");
const { createAuthRouter } = require("./auth-routes");
const { createProjectRouter } = require("./project-routes");
const { createTaskRouter, createAttachmentRouter } = require("./task-routes");
const { createWorkspaceRouter, createInvitationRouter } = require("./workspace-routes");
const { ApiError, errorHandler } = require("./errors");

function createApp({ prisma = prismaDefault, config = loadConfig(), storage = createStorage(config) } = {}) {
  const app = express();
  app.disable("x-powered-by");
  if (config.trustProxy) app.set("trust proxy", config.trustProxy);
  app.use(helmet());
  app.use(cors({
    origin(origin, callback) {
      if (!origin || config.frontendOrigins.includes(origin)) return callback(null, true);
      return callback(null, false);
    },
    credentials: true,
  }));
  app.use(express.json({ limit: "256kb" }));
  app.use(cookieParser());

  const authLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: { error: { code: "rate_limited", message: "Too many authentication attempts. Try again later." } },
  });
  const authenticate = createAuthenticate(config);

  app.get("/api/health", async (req, res) => {
    try {
      await prisma.$queryRaw`SELECT 1`;
      return res.json({ status: "ok" });
    } catch {
      return res.status(503).json({ status: "unavailable", error: { code: "database_unavailable", message: "Database unavailable" } });
    }
  });

  app.use("/api/auth", authLimiter, createAuthRouter({ prisma, config }));
  app.use("/api/workspaces", authenticate, createWorkspaceRouter({ prisma }));
  app.use("/api/invitations", authenticate, createInvitationRouter({ prisma }));
  app.use("/api/projects", authenticate, createProjectRouter({ prisma, storage }));
  app.use("/api/tasks", authenticate, createTaskRouter({ prisma, storage }));
  app.use("/api/attachments", authenticate, createAttachmentRouter({ prisma, storage }));
  app.use((req, res, next) => next(new ApiError(404, "route_not_found", "Route not found")));
  app.use(errorHandler);
  return app;
}

module.exports = { createApp };
