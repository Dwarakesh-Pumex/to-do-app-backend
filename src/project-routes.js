const express = require("express");
const { z } = require("zod");
const { ApiError, asyncHandler, notFound, parse } = require("./errors");
const { canManageWorkspace, getMembership, getPersonalWorkspaceId, getWorkspaceIds, requireMembership } = require("./workspace-access");

const UUID = z.string().uuid();
const createProjectSchema = z.object({
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(2000).optional().default(""),
  workspaceId: UUID.optional(),
}).strict();
const updateProjectSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  description: z.string().trim().max(2000).optional(),
}).strict().refine((data) => Object.keys(data).length > 0, { message: "At least one field is required" });

function createProjectRouter({ prisma, storage }) {
  const router = express.Router();

  router.get("/", asyncHandler(async (req, res) => {
    const workspaceIds = await getWorkspaceIds(prisma, req.user.id);
    const projects = await prisma.project.findMany({
      where: { workspaceId: { in: workspaceIds } },
      orderBy: { updatedAt: "desc" },
      include: { _count: { select: { tasks: true } } },
    });
    return res.json({ data: projects });
  }));

  router.get("/:id", asyncHandler(async (req, res) => {
    const id = parse(UUID, req.params.id);
    const workspaceIds = await getWorkspaceIds(prisma, req.user.id);
    const project = await prisma.project.findFirst({
      where: { id, workspaceId: { in: workspaceIds } },
      include: { tasks: { orderBy: { createdAt: "desc" } } },
    });
    if (!project) throw notFound("Project");
    return res.json({ data: project });
  }));

  router.post("/", asyncHandler(async (req, res) => {
    const input = parse(createProjectSchema, req.body);
    const workspaceId = input.workspaceId || await getPersonalWorkspaceId(prisma, req.user.id);
    await requireMembership(prisma, req.user.id, workspaceId);
    const { workspaceId: ignoredWorkspaceId, ...projectInput } = input;
    const project = await prisma.project.create({ data: { ...projectInput, workspaceId, ownerId: req.user.id } });
    return res.status(201).json({ data: project });
  }));

  router.put("/:id", asyncHandler(async (req, res) => {
    const id = parse(UUID, req.params.id);
    const input = parse(updateProjectSchema, req.body);
    const workspaceIds = await getWorkspaceIds(prisma, req.user.id);
    const existing = await prisma.project.findFirst({ where: { id, workspaceId: { in: workspaceIds } } });
    if (!existing) throw notFound("Project");
    const membership = await requireMembership(prisma, req.user.id, existing.workspaceId);
    if (!canManageWorkspace(membership.role) && existing.ownerId !== req.user.id) throw new ApiError(403, "forbidden", "Only project creators, workspace owners, or admins can edit this project");
    const result = await prisma.project.updateMany({ where: { id, workspaceId: existing.workspaceId }, data: input });
    if (result.count === 0) throw notFound("Project");
    const project = await prisma.project.findFirst({ where: { id, workspaceId: existing.workspaceId } });
    return res.json({ data: project });
  }));

  router.delete("/:id", asyncHandler(async (req, res) => {
    const id = parse(UUID, req.params.id);
    if (req.body?.confirmCascade !== true) {
      throw new ApiError(409, "confirmation_required", "Deleting this project will also delete all its tasks. Confirm with {\"confirmCascade\":true}.");
    }
    const workspaceIds = await getWorkspaceIds(prisma, req.user.id);
    const project = await prisma.project.findFirst({
      where: { id, workspaceId: { in: workspaceIds } },
      include: { tasks: { include: { attachments: true } } },
    });
    if (!project) throw notFound("Project");
    const membership = await requireMembership(prisma, req.user.id, project.workspaceId);
    if (!canManageWorkspace(membership.role) && project.ownerId !== req.user.id) throw new ApiError(403, "forbidden", "Only project creators, workspace owners, or admins can delete this project");
    const keys = project.tasks.flatMap((task) => task.attachments.map((attachment) => attachment.s3Key));
    if (keys.length && !storage.enabled) throw new ApiError(503, "storage_unavailable", "Attachment storage is not configured");
    await Promise.all(keys.map((key) => storage.deleteObject(key)));
    await prisma.project.deleteMany({ where: { id, workspaceId: project.workspaceId } });
    return res.status(204).end();
  }));

  return router;
}

module.exports = { createProjectRouter };
