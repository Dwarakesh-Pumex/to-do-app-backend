const express = require("express");
const { createHash, randomBytes } = require("crypto");
const { z } = require("zod");
const { ApiError, asyncHandler, notFound, parse } = require("./errors");
const { canManageWorkspace, getMembership, requireMembership } = require("./workspace-access");

const UUID = z.string().uuid();
const createWorkspaceSchema = z.object({ name: z.string().trim().min(1).max(120) }).strict();
const inviteSchema = z.object({ email: z.string().trim().email().max(254).transform((email) => email.toLowerCase()) }).strict();
const acceptSchema = z.object({ token: z.string().min(32).max(256) }).strict();
const hashToken = (token) => createHash("sha256").update(token).digest("hex");

function createWorkspaceRouter({ prisma }) {
  const router = express.Router();

  router.get("/", asyncHandler(async (req, res) => {
    const memberships = await prisma.workspaceMember.findMany({ where: { userId: req.user.id }, orderBy: { joinedAt: "asc" } });
    const data = await Promise.all(memberships.map(async (membership) => {
      const workspace = await prisma.workspace.findFirst({ where: { id: membership.workspaceId } });
      return workspace ? { ...workspace, role: membership.role } : null;
    }));
    return res.json({ data: data.filter(Boolean) });
  }));

  router.post("/", asyncHandler(async (req, res) => {
    const { name } = parse(createWorkspaceSchema, req.body);
    const workspace = await prisma.$transaction(async (tx) => {
      const created = await tx.workspace.create({ data: { name, ownerId: req.user.id, isPersonal: false } });
      await tx.workspaceMember.create({ data: { workspaceId: created.id, userId: req.user.id, role: "OWNER" } });
      return created;
    });
    return res.status(201).json({ data: { ...workspace, role: "OWNER" } });
  }));

  router.get("/:id/members", asyncHandler(async (req, res) => {
    const workspaceId = parse(UUID, req.params.id);
    await requireMembership(prisma, req.user.id, workspaceId);
    const members = await prisma.workspaceMember.findMany({ where: { workspaceId }, orderBy: { joinedAt: "asc" } });
    const data = await Promise.all(members.map(async (membership) => {
      const user = await prisma.user.findUnique({ where: { id: membership.userId }, select: { id: true, name: true, email: true } });
      return user ? { ...user, role: membership.role, joinedAt: membership.joinedAt } : null;
    }));
    return res.json({ data: data.filter(Boolean) });
  }));

  router.post("/:id/invitations", asyncHandler(async (req, res) => {
    const workspaceId = parse(UUID, req.params.id);
    const { email } = parse(inviteSchema, req.body);
    const membership = await requireMembership(prisma, req.user.id, workspaceId);
    if (!canManageWorkspace(membership.role)) throw new ApiError(403, "forbidden", "Only workspace owners and admins can invite members");
    const inviter = await prisma.user.findUnique({ where: { id: req.user.id }, select: { email: true } });
    if (email === inviter.email) throw new ApiError(400, "invalid_invitation", "You are already a workspace member");
    const existingMember = await prisma.workspaceMember.findFirst({ where: { workspaceId, user: { is: { email } } } });
    if (existingMember) throw new ApiError(409, "already_a_member", "This person is already a workspace member");
    const now = new Date();
    const previous = await prisma.workspaceInvitation.findFirst({ where: { workspaceId, email, acceptedAt: null, expiresAt: { gt: now } } });
    if (previous) throw new ApiError(409, "invitation_pending", "An unexpired invitation already exists for this email");
    const token = randomBytes(32).toString("base64url");
    const expiresAt = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
    const invitation = await prisma.workspaceInvitation.create({ data: { workspaceId, invitedById: req.user.id, email, tokenHash: hashToken(token), expiresAt } });
    return res.status(201).json({ data: { id: invitation.id, email, token, expiresAt, delivery: "manual" } });
  }));

  return router;
}

function createInvitationRouter({ prisma }) {
  const router = express.Router();
  router.post("/accept", asyncHandler(async (req, res) => {
    const { token } = parse(acceptSchema, req.body);
    const invitation = await prisma.workspaceInvitation.findUnique({ where: { tokenHash: hashToken(token) } });
    const now = new Date();
    if (!invitation || invitation.acceptedAt || invitation.expiresAt <= now) throw notFound("Invitation");
    const user = await prisma.user.findUnique({ where: { id: req.user.id }, select: { id: true, name: true, email: true } });
    if (!user || user.email.toLowerCase() !== invitation.email.toLowerCase()) throw new ApiError(403, "invitation_email_mismatch", "Sign in with the email address this invitation was sent to");
    if (await getMembership(prisma, user.id, invitation.workspaceId)) throw new ApiError(409, "already_a_member", "You are already a workspace member");
    const membership = await prisma.$transaction(async (tx) => {
      const consumed = await tx.workspaceInvitation.updateMany({ where: { id: invitation.id, acceptedAt: null, expiresAt: { gt: now } }, data: { acceptedAt: now } });
      if (consumed.count !== 1) throw new ApiError(409, "invitation_unavailable", "This invitation is no longer available");
      return tx.workspaceMember.create({ data: { workspaceId: invitation.workspaceId, userId: user.id, role: "MEMBER" } });
    });
    return res.status(201).json({ data: { workspaceId: membership.workspaceId, role: membership.role } });
  }));
  return router;
}

module.exports = { createWorkspaceRouter, createInvitationRouter };
