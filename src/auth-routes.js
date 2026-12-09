const express = require("express");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { createHash, randomBytes } = require("crypto");
const { z } = require("zod");
const { asyncHandler, ApiError, parse, unauthorized } = require("./errors");
const { createAuthenticate } = require("./auth-middleware");

const REFRESH_COOKIE = "taskflow_refresh";
const registerSchema = z.object({
  name: z.string().trim().min(1).max(100),
  email: z.string().trim().email().max(254).transform((value) => value.toLowerCase()),
  password: z.string().min(8).max(128),
}).strict();
const loginSchema = z.object({
  email: z.string().trim().email().max(254).transform((value) => value.toLowerCase()),
  password: z.string().min(1).max(128),
}).strict();

const tokenHash = (token) => createHash("sha256").update(token).digest("hex");
const userDto = ({ id, name, email, createdAt }) => ({ id, name, email, createdAt });

function cookieOptions(config) {
  return {
    httpOnly: true,
    secure: config.isProduction || config.cookieSameSite === "none",
    sameSite: config.cookieSameSite,
    path: "/api/auth",
    ...(config.cookieDomain ? { domain: config.cookieDomain } : {}),
  };
}

function signAccessToken(user, config) {
  return jwt.sign({ email: user.email }, config.jwtAccessSecret, {
    subject: user.id,
    algorithm: "HS256",
    issuer: "taskflow-api",
    audience: "taskflow-client",
    expiresIn: `${config.accessTokenMinutes}m`,
  });
}

async function createRefreshSession(tx, userId, config, now = new Date()) {
  const token = randomBytes(48).toString("base64url");
  const expiresAt = new Date(now.getTime() + config.refreshTokenDays * 24 * 60 * 60 * 1000);
  await tx.refreshSession.create({ data: { userId, tokenHash: tokenHash(token), expiresAt } });
  return { token, expiresAt };
}

function createAuthRouter({ prisma, config }) {
  const router = express.Router();
  const authenticate = createAuthenticate(config);
  const sameOrigin = (req, res, next) => {
    const origin = req.get("origin");
    if (origin && !config.frontendOrigins.includes(origin)) {
      return next(new ApiError(403, "origin_not_allowed", "Request origin is not allowed"));
    }
    return next();
  };

  router.post("/register", sameOrigin, asyncHandler(async (req, res) => {
    const input = parse(registerSchema, req.body);
    const passwordHash = await bcrypt.hash(input.password, 12);
    const now = new Date();
    const created = await prisma.$transaction(async (tx) => {
      if (await tx.user.findUnique({ where: { email: input.email } })) {
        throw new ApiError(409, "email_exists", "An account with this email already exists");
      }
      const user = await tx.user.create({ data: { name: input.name, email: input.email, passwordHash } });
      const workspace = await tx.workspace.create({ data: { name: `${user.name}'s workspace`.slice(0, 120), isPersonal: true, ownerId: user.id } });
      await tx.workspaceMember.create({ data: { workspaceId: workspace.id, userId: user.id, role: "OWNER" } });
      const refresh = await createRefreshSession(tx, user.id, config, now);
      return { user, refresh, workspace };
    });
    res.cookie(REFRESH_COOKIE, created.refresh.token, { ...cookieOptions(config), expires: created.refresh.expiresAt });
    return res.status(201).json({ data: { user: userDto(created.user), defaultWorkspaceId: created.workspace.id, accessToken: signAccessToken(created.user, config) } });
  }));

  router.post("/login", sameOrigin, asyncHandler(async (req, res) => {
    const input = parse(loginSchema, req.body);
    const user = await prisma.user.findUnique({ where: { email: input.email } });
    if (!user || !(await bcrypt.compare(input.password, user.passwordHash))) {
      throw new ApiError(401, "invalid_credentials", "Email or password is incorrect");
    }
    const refresh = await createRefreshSession(prisma, user.id, config);
    res.cookie(REFRESH_COOKIE, refresh.token, { ...cookieOptions(config), expires: refresh.expiresAt });
    return res.json({ data: { user: userDto(user), accessToken: signAccessToken(user, config) } });
  }));

  router.post("/refresh", sameOrigin, asyncHandler(async (req, res) => {
    const oldToken = req.cookies?.[REFRESH_COOKIE];
    if (!oldToken) throw unauthorized();
    const session = await prisma.refreshSession.findUnique({ where: { tokenHash: tokenHash(oldToken) }, include: { user: true } });
    const now = new Date();
    if (!session || session.revokedAt || session.expiresAt <= now || !session.user) {
      res.clearCookie(REFRESH_COOKIE, cookieOptions(config));
      throw unauthorized();
    }
    const refresh = await prisma.$transaction(async (tx) => {
      const rotated = await tx.refreshSession.updateMany({
        where: { id: session.id, revokedAt: null, expiresAt: { gt: now } },
        data: { revokedAt: now },
      });
      if (rotated.count !== 1) return null;
      return createRefreshSession(tx, session.userId, config, now);
    });
    if (!refresh) {
      res.clearCookie(REFRESH_COOKIE, cookieOptions(config));
      throw unauthorized();
    }
    res.cookie(REFRESH_COOKIE, refresh.token, { ...cookieOptions(config), expires: refresh.expiresAt });
    return res.json({ data: { user: userDto(session.user), accessToken: signAccessToken(session.user, config) } });
  }));

  router.post("/logout", sameOrigin, asyncHandler(async (req, res) => {
    const token = req.cookies?.[REFRESH_COOKIE];
    if (token) {
      await prisma.refreshSession.updateMany({
        where: { tokenHash: tokenHash(token), revokedAt: null },
        data: { revokedAt: new Date() },
      });
    }
    res.clearCookie(REFRESH_COOKIE, cookieOptions(config));
    return res.status(204).end();
  }));

  router.get("/me", authenticate, asyncHandler(async (req, res) => {
    const user = await prisma.user.findUnique({ where: { id: req.user.id }, select: { id: true, name: true, email: true, createdAt: true } });
    if (!user) throw unauthorized();
    return res.json({ data: { user } });
  }));

  return router;
}

module.exports = { createAuthRouter, REFRESH_COOKIE, tokenHash, cookieOptions };
