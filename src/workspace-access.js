const { ApiError, notFound } = require("./errors");

async function getMembership(prisma, userId, workspaceId) {
  return prisma.workspaceMember.findFirst({ where: { userId, workspaceId } });
}

async function getWorkspaceIds(prisma, userId) {
  const memberships = await prisma.workspaceMember.findMany({ where: { userId }, select: { workspaceId: true } });
  return memberships.map((membership) => membership.workspaceId);
}

async function requireMembership(prisma, userId, workspaceId) {
  const membership = await getMembership(prisma, userId, workspaceId);
  if (!membership) throw notFound("Workspace");
  return membership;
}

async function getPersonalWorkspaceId(prisma, userId) {
  const workspace = await prisma.workspace.findFirst({ where: { ownerId: userId, isPersonal: true }, select: { id: true } });
  if (!workspace) throw new ApiError(409, "personal_workspace_missing", "Personal workspace has not been initialized");
  return workspace.id;
}

const canManageWorkspace = (role) => role === "OWNER" || role === "ADMIN";

module.exports = { getMembership, getWorkspaceIds, requireMembership, getPersonalWorkspaceId, canManageWorkspace };
