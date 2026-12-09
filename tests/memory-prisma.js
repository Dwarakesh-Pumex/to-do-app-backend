const { randomUUID } = require("node:crypto");

function createMemoryPrisma() {
  const state = { users: [], workspaces: [], members: [], invitations: [], projects: [], tasks: [], attachments: [], sessions: [] };

  function relationRecord(model, row, relation) {
    if (model === "attachments" && relation === "task") return state.tasks.find((task) => task.id === row.taskId);
    if (model === "tasks" && relation === "project") return state.projects.find((project) => project.id === row.projectId) || null;
    if (model === "sessions" && relation === "user") return state.users.find((user) => user.id === row.userId);
    if (model === "members" && relation === "user") return state.users.find((user) => user.id === row.userId);
    if (model === "members" && relation === "workspace") return state.workspaces.find((workspace) => workspace.id === row.workspaceId);
    return null;
  }

  function matches(model, row, where = {}) {
    return Object.entries(where).every(([key, condition]) => {
      if (key === "OR") return condition.some((entry) => matches(model, row, entry));
      if (condition && typeof condition === "object" && !Array.isArray(condition) && Object.hasOwn(condition, "in")) return condition.in.includes(row[key]);
      if (key === "task" || key === "project" || key === "user") {
        const related = relationRecord(model, row, key);
        const relationWhere = condition.is || condition;
        return Boolean(related && matches(key === "task" ? "tasks" : key === "project" ? "projects" : "users", related, relationWhere));
      }
      if (condition && typeof condition === "object" && !(condition instanceof Date)) {
        if (Object.hasOwn(condition, "contains")) {
          const source = String(row[key] || "");
          return condition.mode === "insensitive"
            ? source.toLowerCase().includes(condition.contains.toLowerCase())
            : source.includes(condition.contains);
        }
        if (Object.hasOwn(condition, "gt")) return row[key] > condition.gt;
        if (Object.hasOwn(condition, "lt")) return row[key] < condition.lt;
      }
      return row[key] === condition;
    });
  }

  function pick(row, select) {
    if (!select) return row;
    return Object.fromEntries(Object.entries(select).filter(([, enabled]) => enabled).map(([key]) => [key, row[key]]));
  }

  function decorate(model, row, include) {
    if (!include) return row;
    const output = { ...row };
    if (include.user && model === "sessions") output.user = relationRecord(model, row, "user");
    if (include.user && model === "members") output.user = relationRecord(model, row, "user");
    if (include.project && model === "tasks") output.project = relationRecord(model, row, "project");
    if (include.task && model === "attachments") output.task = relationRecord(model, row, "task");
    if (include.tasks && model === "projects") output.tasks = state.tasks.filter((task) => task.projectId === row.id).map((task) => include.tasks.include?.attachments ? { ...task, attachments: state.attachments.filter((attachment) => attachment.taskId === task.id) } : task);
    if (include.attachments && model === "tasks") output.attachments = state.attachments.filter((attachment) => attachment.taskId === row.id);
    if (include._count && model === "projects") output._count = { tasks: state.tasks.filter((task) => task.projectId === row.id).length };
    return output;
  }

  const makeModel = (collectionName) => {
    const collection = () => state[collectionName];
    return {
      async findUnique({ where, select, include } = {}) {
        const row = collection().find((item) => matches(collectionName, item, where));
        if (!row) return null;
        return pick(decorate(collectionName, row, include), select);
      },
      async findFirst({ where, select, include } = {}) {
        const row = collection().find((item) => matches(collectionName, item, where));
        return row ? pick(decorate(collectionName, row, include), select) : null;
      },
      async findMany({ where, select, include, skip = 0, take, orderBy } = {}) {
        let rows = collection().filter((item) => matches(collectionName, item, where));
        if (orderBy && !Array.isArray(orderBy)) orderBy = [orderBy];
        for (const order of [...(orderBy || [])].reverse()) {
          const [key, value] = Object.entries(order)[0] || [];
          const direction = typeof value === "string" ? value : value?.sort;
          if (key) rows = [...rows].sort((a, b) => (a[key] > b[key] ? 1 : a[key] < b[key] ? -1 : 0) * (direction === "desc" ? -1 : 1));
        }
        rows = rows.slice(skip, take === undefined ? undefined : skip + take);
        return rows.map((row) => pick(decorate(collectionName, row, include), select));
      },
      async count({ where } = {}) { return collection().filter((row) => matches(collectionName, row, where)).length; },
      async create({ data, include } = {}) {
        const now = new Date();
        const row = { id: randomUUID(), createdAt: now, updatedAt: now, ...(collectionName === "sessions" ? { revokedAt: null } : {}), ...(collectionName === "invitations" ? { acceptedAt: null } : {}), ...data };
        collection().push(row);
        return decorate(collectionName, row, include);
      },
      async updateMany({ where, data } = {}) {
        const rows = collection().filter((row) => matches(collectionName, row, where));
        rows.forEach((row) => Object.assign(row, data, { updatedAt: new Date() }));
        return { count: rows.length };
      },
      async deleteMany({ where } = {}) {
        const doomed = collection().filter((row) => matches(collectionName, row, where));
        state[collectionName] = collection().filter((row) => !doomed.includes(row));
        if (collectionName === "tasks") {
          const ids = doomed.map((row) => row.id);
          state.attachments = state.attachments.filter((item) => !ids.includes(item.taskId));
        }
        if (collectionName === "projects") {
          const ids = doomed.map((row) => row.id);
          const taskIds = state.tasks.filter((item) => ids.includes(item.projectId)).map((item) => item.id);
          state.tasks = state.tasks.filter((item) => !taskIds.includes(item.id));
          state.attachments = state.attachments.filter((item) => !taskIds.includes(item.taskId));
        }
        return { count: doomed.length };
      },
      async delete({ where } = {}) {
        const row = collection().find((item) => matches(collectionName, item, where));
        if (!row) throw Object.assign(new Error("Record not found"), { code: "P2025" });
        await this.deleteMany({ where: { id: row.id } });
        return row;
      },
    };
  };

  return {
    _state: state,
    user: makeModel("users"),
    workspace: makeModel("workspaces"),
    workspaceMember: makeModel("members"),
    workspaceInvitation: makeModel("invitations"),
    project: makeModel("projects"),
    task: makeModel("tasks"),
    taskAttachment: makeModel("attachments"),
    refreshSession: makeModel("sessions"),
    async $transaction(callback) { return callback(this); },
    async $queryRaw() { return [{ "?column?": 1 }]; },
  };
}

module.exports = { createMemoryPrisma };
