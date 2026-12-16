const express = require("express");
const { randomUUID } = require("crypto");
const { z } = require("zod");
const { ApiError, asyncHandler, notFound, parse } = require("./errors");
const { canManageWorkspace, getMembership, getPersonalWorkspaceId, getWorkspaceIds, requireMembership } = require("./workspace-access");

const UUID = z.string().uuid();
const statusSchema = z.enum(["TODO", "IN_PROGRESS", "COMPLETED"]);
const prioritySchema = z.enum(["LOW", "MEDIUM", "HIGH"]);
const validDate = (value) => {
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value;
};
const dueDateSchema = z.union([
  z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(validDate, "Use a valid YYYY-MM-DD date").transform((value) => new Date(`${value}T00:00:00.000Z`)),
  z.null(),
]);
const createTaskSchema = z.object({
  title: z.string().trim().min(1).max(200),
  description: z.string().trim().max(5000).optional().default(""),
  status: statusSchema.optional().default("TODO"),
  priority: prioritySchema.optional().default("MEDIUM"),
  dueDate: dueDateSchema.optional(),
  projectId: UUID.nullable().optional(),
  workspaceId: UUID.optional(),
  assigneeId: UUID.nullable().optional(),
}).strict();
const updateTaskSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  description: z.string().trim().max(5000).optional(),
  status: statusSchema.optional(),
  priority: prioritySchema.optional(),
  dueDate: dueDateSchema.optional(),
  projectId: UUID.nullable().optional(),
  assigneeId: UUID.nullable().optional(),
}).strict().refine((data) => Object.keys(data).length > 0, { message: "At least one field is required" });
const listQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  search: z.string().trim().max(100).optional(),
  status: statusSchema.optional(),
  priority: prioritySchema.optional(),
  scope: z.enum(["mine", "team"]).default("mine"),
  projectId: UUID.optional(),
  workspaceId: UUID.optional(),
  assigneeId: UUID.optional(),
}).strict();
const uploadSchema = z.object({
  fileName: z.string().trim().min(1).max(255),
  mimeType: z.enum(["image/jpeg", "image/png", "image/webp", "image/gif"]),
  fileSize: z.number().int().min(1).max(10 * 1024 * 1024),
}).strict();

function cleanFileName(fileName) {
  return fileName.replace(/[\\/]/g, "_").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 255);
}

function createTaskRouter({ prisma, storage }) {
  const router = express.Router();

  router.get("/", asyncHandler(async (req, res) => {
    const query = parse(listQuerySchema, req.query);
    const workspaceIds = await getWorkspaceIds(prisma, req.user.id);
    if (query.workspaceId) await requireMembership(prisma, req.user.id, query.workspaceId);
    if (query.scope === "mine" && query.assigneeId && query.assigneeId !== req.user.id) {
      throw new ApiError(400, "invalid_filter", "My tasks can only be filtered by the signed-in user");
    }
    if (query.scope === "team" && query.assigneeId) {
      const assigneeMember = await prisma.workspaceMember.findFirst({ where: { userId: query.assigneeId, workspaceId: query.workspaceId ? query.workspaceId : { in: workspaceIds } } });
      if (!assigneeMember) throw notFound("Workspace member");
    }
    const where = {
      workspaceId: query.workspaceId || { in: workspaceIds },
      ...(query.scope === "mine" ? { assigneeId: req.user.id } : {}),
      ...(query.scope === "team" && query.assigneeId ? { assigneeId: query.assigneeId } : {}),
      ...(query.status ? { status: query.status } : {}),
      ...(query.priority ? { priority: query.priority } : {}),
      ...(query.projectId ? { projectId: query.projectId } : {}),
      ...(query.search ? { OR: [
        { title: { contains: query.search, mode: "insensitive" } },
        { description: { contains: query.search, mode: "insensitive" } },
      ] } : {}),
    };
    const [tasks, total] = await Promise.all([
      prisma.task.findMany({
        where,
        orderBy: [{ dueDate: { sort: "asc", nulls: "last" } }, { createdAt: "desc" }],
        skip: (query.page - 1) * query.limit,
        take: query.limit,
        include: { project: { select: { id: true, name: true } } },
      }),
      prisma.task.count({ where }),
    ]);
    return res.json({ data: tasks, pagination: { page: query.page, limit: query.limit, total, totalPages: Math.ceil(total / query.limit) } });
  }));

  router.post("/", asyncHandler(async (req, res) => {
    const input = parse(createTaskSchema, req.body);
    const workspaceIds = await getWorkspaceIds(prisma, req.user.id);
    let project = null;
    if (input.projectId) {
      project = await prisma.project.findFirst({ where: { id: input.projectId, workspaceId: { in: workspaceIds } }, select: { id: true, workspaceId: true } });
      if (!project) throw notFound("Project");
    }
    if (project && input.workspaceId && project.workspaceId !== input.workspaceId) throw new ApiError(400, "invalid_project_workspace", "The selected project belongs to a different workspace");
    const workspaceId = project?.workspaceId || input.workspaceId || await getPersonalWorkspaceId(prisma, req.user.id);
    await requireMembership(prisma, req.user.id, workspaceId);
    const assigneeId = input.assigneeId === undefined ? req.user.id : input.assigneeId;
    if (assigneeId && !(await getMembership(prisma, assigneeId, workspaceId))) throw notFound("Workspace member");
    const { workspaceId: ignoredWorkspaceId, assigneeId: ignoredAssigneeId, ...taskInput } = input;
    const task = await prisma.task.create({ data: { ...taskInput, ownerId: req.user.id, workspaceId, assigneeId }, include: { project: { select: { id: true, name: true } } } });
    return res.status(201).json({ data: task });
  }));

  router.post("/:id/attachments/presign", asyncHandler(async (req, res) => {
    const id = parse(UUID, req.params.id);
    const input = parse(uploadSchema, req.body);
    const workspaceIds = await getWorkspaceIds(prisma, req.user.id);
    const task = await prisma.task.findFirst({ where: { id, workspaceId: { in: workspaceIds } }, select: { id: true } });
    if (!task) throw notFound("Task");
    if (!storage.enabled) throw new ApiError(503, "storage_unavailable", "Image storage is not configured");
    const s3Key = `taskflow-ha/users/${req.user.id}/tasks/${task.id}/${randomUUID()}`;
    const uploadUrl = await storage.createUploadUrl({ key: s3Key, mimeType: input.mimeType, fileSize: input.fileSize });
    const attachment = await prisma.taskAttachment.create({ data: {
      taskId: task.id,
      uploadedById: req.user.id,
      s3Key,
      fileName: cleanFileName(input.fileName),
      mimeType: input.mimeType,
      fileSize: input.fileSize,
    } });
    return res.status(201).json({ data: { id: attachment.id, fileName: attachment.fileName, mimeType: attachment.mimeType, fileSize: attachment.fileSize, uploadUrl, method: "PUT", expiresIn: 300 } });
  }));

  router.get("/:id/attachments", asyncHandler(async (req, res) => {
    const id = parse(UUID, req.params.id);
    const workspaceIds = await getWorkspaceIds(prisma, req.user.id);
    const task = await prisma.task.findFirst({ where: { id, workspaceId: { in: workspaceIds } }, select: { id: true } });
    if (!task) throw notFound("Task");
    const attachments = await prisma.taskAttachment.findMany({ where: { taskId: task.id }, orderBy: { createdAt: "desc" } });
    if (attachments.length && !storage.enabled) throw new ApiError(503, "storage_unavailable", "Image storage is not configured");
    const data = await Promise.all(attachments.map(async (attachment) => ({
      id: attachment.id,
      fileName: attachment.fileName,
      mimeType: attachment.mimeType,
      fileSize: attachment.fileSize,
      createdAt: attachment.createdAt,
      url: await storage.createDownloadUrl(attachment.s3Key),
    })));
    return res.json({ data });
  }));

  router.get("/:id", asyncHandler(async (req, res) => {
    const id = parse(UUID, req.params.id);
    const workspaceIds = await getWorkspaceIds(prisma, req.user.id);
    const task = await prisma.task.findFirst({ where: { id, workspaceId: { in: workspaceIds } }, include: { project: { select: { id: true, name: true } } } });
    if (!task) throw notFound("Task");
    return res.json({ data: task });
  }));

  router.put("/:id", asyncHandler(async (req, res) => {
    const id = parse(UUID, req.params.id);
    const input = parse(updateTaskSchema, req.body);
    const workspaceIds = await getWorkspaceIds(prisma, req.user.id);
    const existing = await prisma.task.findFirst({ where: { id, workspaceId: { in: workspaceIds } } });
    if (!existing) throw notFound("Task");
    if (input.projectId) {
      const project = await prisma.project.findFirst({ where: { id: input.projectId, workspaceId: existing.workspaceId }, select: { id: true } });
      if (!project) throw notFound("Project");
    }
    if (input.assigneeId && !(await getMembership(prisma, input.assigneeId, existing.workspaceId))) throw notFound("Workspace member");
    const result = await prisma.task.updateMany({ where: { id, workspaceId: existing.workspaceId }, data: input });
    if (result.count === 0) throw notFound("Task");
    const task = await prisma.task.findFirst({ where: { id, workspaceId: existing.workspaceId }, include: { project: { select: { id: true, name: true } } } });
    return res.json({ data: task });
  }));

  router.delete("/:id", asyncHandler(async (req, res) => {
    const id = parse(UUID, req.params.id);
    const workspaceIds = await getWorkspaceIds(prisma, req.user.id);
    const task = await prisma.task.findFirst({ where: { id, workspaceId: { in: workspaceIds } }, include: { attachments: true } });
    if (!task) throw notFound("Task");
    const membership = await requireMembership(prisma, req.user.id, task.workspaceId);
    if (!canManageWorkspace(membership.role) && task.ownerId !== req.user.id && task.assigneeId !== req.user.id) throw new ApiError(403, "forbidden", "Only the task creator, assignee, workspace owner, or admin can delete this task");
    if (task.attachments.length && !storage.enabled) throw new ApiError(503, "storage_unavailable", "Attachment storage is not configured");
    await Promise.all(task.attachments.map((attachment) => storage.deleteObject(attachment.s3Key)));
    await prisma.task.deleteMany({ where: { id, workspaceId: task.workspaceId } });
    return res.status(204).end();
  }));

  return router;
}

function createAttachmentRouter({ prisma, storage }) {
  const router = express.Router();
  router.delete("/:id", asyncHandler(async (req, res) => {
    const id = parse(UUID, req.params.id);
    const workspaceIds = await getWorkspaceIds(prisma, req.user.id);
    const attachment = await prisma.taskAttachment.findFirst({
      where: { id, task: { is: { workspaceId: { in: workspaceIds } } } },
      include: { task: true },
    });
    if (!attachment) throw notFound("Attachment");
    const membership = await requireMembership(prisma, req.user.id, attachment.task.workspaceId);
    if (!canManageWorkspace(membership.role) && attachment.uploadedById !== req.user.id && attachment.task.ownerId !== req.user.id && attachment.task.assigneeId !== req.user.id) {
      throw new ApiError(403, "forbidden", "Only the uploader, task creator, assignee, workspace owner, or admin can delete this attachment");
    }
    if (!storage.enabled) throw new ApiError(503, "storage_unavailable", "Image storage is not configured");
    await storage.deleteObject(attachment.s3Key);
    await prisma.taskAttachment.deleteMany({ where: { id } });
    return res.status(204).end();
  }));
  return router;
}

module.exports = { createTaskRouter, createAttachmentRouter };
