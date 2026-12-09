const test = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { createApp } = require("../src/app");
const { createMemoryPrisma } = require("./memory-prisma");
const { tokenHash } = require("../src/auth-routes");

const config = {
  nodeEnv: "test",
  port: 5001,
  databaseUrl: "postgresql://unused:unused@localhost:5432/taskflow_test",
  jwtAccessSecret: "test-secret-that-is-long-enough-for-hmac-signing",
  accessTokenMinutes: 15,
  refreshTokenDays: 2,
  frontendOrigins: ["http://localhost:5173"],
  cookieSameSite: "lax",
  isProduction: false,
  awsRegion: "ap-southeast-2",
};

function setup({ storageEnabled = false } = {}) {
  const prisma = createMemoryPrisma();
  const deletedKeys = [];
  const storage = {
    enabled: storageEnabled,
    async createUploadUrl({ key }) { return `https://s3.test/upload/${encodeURIComponent(key)}`; },
    async createDownloadUrl(key) { return `https://s3.test/download/${encodeURIComponent(key)}`; },
    async deleteObject(key) { deletedKeys.push(key); },
  };
  const app = createApp({ prisma, config, storage });
  return { app, prisma, storage, deletedKeys };
}

async function register(app, { name = "Alex Example", email = "alex@example.test", password = "correct-horse-battery" } = {}) {
  const agent = request.agent(app);
  const response = await agent.post("/api/auth/register").send({ name, email, password });
  return { agent, response, token: response.body.data?.accessToken, user: response.body.data?.user };
}

async function createProject(app, token, name = "Private project") {
  return request(app).post("/api/projects").set("Authorization", `Bearer ${token}`).send({ name, description: "A project" });
}

async function createTask(app, token, fields = {}) {
  return request(app).post("/api/tasks").set("Authorization", `Bearer ${token}`).send({ title: "Ship the feature", ...fields });
}

test("registers, logs in, returns safe user data, and protects /me", async () => {
  const { app, prisma } = setup();
  const account = await register(app);
  assert.equal(account.response.status, 201);
  assert.equal(account.user.email, "alex@example.test");
  assert.equal("passwordHash" in account.user, false);
  assert.notEqual(prisma._state.users[0].passwordHash, "correct-horse-battery");
  assert.match(account.response.headers["set-cookie"][0], /HttpOnly/i);

  const me = await request(app).get("/api/auth/me").set("Authorization", `Bearer ${account.token}`);
  assert.equal(me.status, 200);
  assert.equal(me.body.data.user.id, account.user.id);
  assert.equal((await request(app).get("/api/auth/me")).status, 401);

  const login = await request(app).post("/api/auth/login").send({ email: "ALEX@example.test", password: "correct-horse-battery" });
  assert.equal(login.status, 200);
  assert.equal("passwordHash" in login.body.data.user, false);
  assert.equal("refreshToken" in login.body.data, false);
});

test("rejects duplicate registration and invalid login credentials", async () => {
  const { app } = setup();
  await register(app);
  const duplicate = await request(app).post("/api/auth/register").send({ name: "Alex Two", email: "ALEX@example.test", password: "another-good-password" });
  assert.equal(duplicate.status, 409);
  const invalid = await request(app).post("/api/auth/login").send({ email: "alex@example.test", password: "wrong-password" });
  assert.equal(invalid.status, 401);
  const invalidInput = await request(app).post("/api/auth/register").send({ name: "", email: "bad", password: "short" });
  assert.equal(invalidInput.status, 400);
});

test("rotates HttpOnly refresh tokens and revokes the session on logout", async () => {
  const { app, prisma } = setup();
  const account = await register(app);
  const firstCookie = account.response.headers["set-cookie"][0].split(";")[0];
  assert.equal(prisma._state.sessions[0].tokenHash, tokenHash(firstCookie.slice(firstCookie.indexOf("=") + 1)));
  const refreshed = await request(app).post("/api/auth/refresh").set("Cookie", firstCookie);
  assert.equal(refreshed.status, 200);
  const rotatedCookie = refreshed.headers["set-cookie"][0].split(";")[0];
  assert.notEqual(rotatedCookie, firstCookie);
  assert.equal(prisma._state.sessions.filter((session) => session.revokedAt).length, 1);
  assert.equal((await request(app).post("/api/auth/logout").set("Cookie", rotatedCookie)).status, 204);
  assert.equal((await request(app).post("/api/auth/refresh").set("Cookie", rotatedCookie)).status, 401);
});

test("isolates project reads, updates, and deletes by authenticated owner", async () => {
  const { app } = setup();
  const owner = await register(app);
  const other = await register(app, { name: "Morgan Example", email: "morgan@example.test" });
  const created = await createProject(app, owner.token);
  const projectId = created.body.data.id;
  assert.equal(created.status, 201);
  assert.equal((await request(app).get("/api/projects").set("Authorization", `Bearer ${other.token}`)).body.data.length, 0);
  assert.equal((await request(app).get(`/api/projects/${projectId}`).set("Authorization", `Bearer ${other.token}`)).status, 404);
  assert.equal((await request(app).put(`/api/projects/${projectId}`).set("Authorization", `Bearer ${other.token}`).send({ name: "stolen" })).status, 404);
  assert.equal((await request(app).delete(`/api/projects/${projectId}`).set("Authorization", `Bearer ${other.token}`).send({ confirmCascade: true })).status, 404);

  const updated = await request(app).put(`/api/projects/${projectId}`).set("Authorization", `Bearer ${owner.token}`).send({ name: "Renamed" });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.data.name, "Renamed");
});

test("isolates task reads, updates, and deletes and rejects another user's project", async () => {
  const { app } = setup();
  const owner = await register(app);
  const other = await register(app, { name: "Morgan Example", email: "morgan@example.test" });
  const project = await createProject(app, owner.token);
  const created = await createTask(app, owner.token, { projectId: project.body.data.id });
  const taskId = created.body.data.id;
  assert.equal(created.status, 201);
  assert.equal((await request(app).get(`/api/tasks/${taskId}`).set("Authorization", `Bearer ${other.token}`)).status, 404);
  assert.equal((await request(app).put(`/api/tasks/${taskId}`).set("Authorization", `Bearer ${other.token}`).send({ title: "stolen" })).status, 404);
  assert.equal((await request(app).delete(`/api/tasks/${taskId}`).set("Authorization", `Bearer ${other.token}`)).status, 404);

  const invalidRelation = await createTask(app, other.token, { projectId: project.body.data.id });
  assert.equal(invalidRelation.status, 404);
  const ownerSpoof = await createTask(app, other.token, { ownerId: owner.user.id });
  assert.equal(ownerSpoof.status, 400);
});

test("invites workspace members and separates my tasks from the team task view", async () => {
  const { app } = setup();
  const owner = await register(app, { name: "Team owner", email: "owner@example.test" });
  const teammate = await register(app, { name: "Team member", email: "member@example.test" });
  const outsider = await register(app, { name: "Outside user", email: "outside@example.test" });
  const ownerHeaders = { Authorization: `Bearer ${owner.token}` };
  const memberHeaders = { Authorization: `Bearer ${teammate.token}` };
  const team = await request(app).post("/api/workspaces").set(ownerHeaders).send({ name: "Design team" });
  assert.equal(team.status, 201);
  const workspaceId = team.body.data.id;

  const invitation = await request(app).post(`/api/workspaces/${workspaceId}/invitations`).set(ownerHeaders).send({ email: "member@example.test" });
  assert.equal(invitation.status, 201);
  assert.equal(invitation.body.data.delivery, "manual");
  const joined = await request(app).post("/api/invitations/accept").set(memberHeaders).send({ token: invitation.body.data.token });
  assert.equal(joined.status, 201);
  assert.equal((await request(app).get(`/api/workspaces/${workspaceId}/members`).set(ownerHeaders)).body.data.length, 2);

  const assigned = await createTask(app, owner.token, { workspaceId, assigneeId: teammate.user.id, title: "Prepare team demo" });
  assert.equal(assigned.status, 201);
  assert.equal(assigned.body.data.assigneeId, teammate.user.id);
  const ownerMine = await request(app).get(`/api/tasks?workspaceId=${workspaceId}`).set(ownerHeaders);
  assert.equal(ownerMine.body.pagination.total, 0);
  const ownerTeam = await request(app).get(`/api/tasks?scope=team&workspaceId=${workspaceId}`).set(ownerHeaders);
  assert.equal(ownerTeam.body.pagination.total, 1);
  const memberMine = await request(app).get(`/api/tasks?workspaceId=${workspaceId}`).set(memberHeaders);
  assert.equal(memberMine.body.pagination.total, 1);

  const outsiderRead = await request(app).get(`/api/tasks/${assigned.body.data.id}`).set("Authorization", `Bearer ${outsider.token}`);
  assert.equal(outsiderRead.status, 404);
  const invalidAssignee = await createTask(app, owner.token, { workspaceId, assigneeId: outsider.user.id });
  assert.equal(invalidAssignee.status, 404);
});

test("validates task fields and supports search, filtering, and pagination", async () => {
  const { app } = setup();
  const account = await register(app);
  await createTask(app, account.token, { title: "Write launch plan", status: "IN_PROGRESS", priority: "HIGH" });
  await createTask(app, account.token, { title: "Review icon set", status: "TODO", priority: "LOW" });
  const result = await request(app).get("/api/tasks?search=LAUNCH&status=IN_PROGRESS&page=1&limit=1").set("Authorization", `Bearer ${account.token}`);
  assert.equal(result.status, 200);
  assert.equal(result.body.data.length, 1);
  assert.equal(result.body.pagination.total, 1);
  assert.equal(result.body.data[0].title, "Write launch plan");
  assert.equal((await request(app).get("/api/tasks?limit=101").set("Authorization", `Bearer ${account.token}`)).status, 400);
  assert.equal((await createTask(app, account.token, { status: "STARTED" })).status, 400);
});

test("confirms project task cascade before deleting", async () => {
  const { app } = setup();
  const account = await register(app);
  const project = await createProject(app, account.token);
  await createTask(app, account.token, { projectId: project.body.data.id });
  const headers = { Authorization: `Bearer ${account.token}` };
  assert.equal((await request(app).delete(`/api/projects/${project.body.data.id}`).set(headers)).status, 409);
  assert.equal((await request(app).delete(`/api/projects/${project.body.data.id}`).set(headers).send({ confirmCascade: true })).status, 204);
  assert.equal((await request(app).get("/api/tasks").set(headers)).body.pagination.total, 0);
});

test("prepares private image uploads and enforces task and attachment ownership", async () => {
  const { app, deletedKeys } = setup({ storageEnabled: true });
  const owner = await register(app);
  const other = await register(app, { name: "Morgan Example", email: "morgan@example.test" });
  const task = await createTask(app, owner.token);
  const taskId = task.body.data.id;
  const ownerHeaders = { Authorization: `Bearer ${owner.token}` };
  const upload = await request(app).post(`/api/tasks/${taskId}/attachments/presign`).set(ownerHeaders).send({ fileName: "photo.png", mimeType: "image/png", fileSize: 1024 });
  assert.equal(upload.status, 201);
  assert.equal(upload.body.data.method, "PUT");
  assert.match(upload.body.data.uploadUrl, /^https:\/\/s3\.test/);
  assert.equal("s3Key" in upload.body.data, false);
  const attachmentId = upload.body.data.id;

  const list = await request(app).get(`/api/tasks/${taskId}/attachments`).set(ownerHeaders);
  assert.equal(list.status, 200);
  assert.equal(list.body.data[0].fileName, "photo.png");
  assert.match(list.body.data[0].url, /^https:\/\/s3\.test/);
  assert.equal((await request(app).get(`/api/tasks/${taskId}/attachments`).set("Authorization", `Bearer ${other.token}`)).status, 404);
  assert.equal((await request(app).delete(`/api/attachments/${attachmentId}`).set("Authorization", `Bearer ${other.token}`)).status, 404);
  assert.equal(deletedKeys.length, 0);
  assert.equal((await request(app).delete(`/api/attachments/${attachmentId}`).set(ownerHeaders)).status, 204);
  assert.equal(deletedKeys.length, 1);

  const invalidImage = await request(app).post(`/api/tasks/${taskId}/attachments/presign`).set(ownerHeaders).send({ fileName: "script.svg", mimeType: "image/svg+xml", fileSize: 20 });
  assert.equal(invalidImage.status, 400);
});

test("runs without an S3 bucket and reports attachment storage as unavailable", async () => {
  const { app } = setup({ storageEnabled: false });
  const account = await register(app);
  const task = await createTask(app, account.token);
  const response = await request(app).post(`/api/tasks/${task.body.data.id}/attachments/presign`)
    .set("Authorization", `Bearer ${account.token}`)
    .send({ fileName: "photo.jpg", mimeType: "image/jpeg", fileSize: 64 });
  assert.equal(response.status, 503);
  assert.equal(response.body.error.code, "storage_unavailable");
});

test("deletes attached S3 objects when a task is deleted", async () => {
  const { app, deletedKeys } = setup({ storageEnabled: true });
  const account = await register(app);
  const task = await createTask(app, account.token);
  const headers = { Authorization: `Bearer ${account.token}` };
  await request(app).post(`/api/tasks/${task.body.data.id}/attachments/presign`).set(headers).send({ fileName: "proof.webp", mimeType: "image/webp", fileSize: 400 });
  assert.equal((await request(app).delete(`/api/tasks/${task.body.data.id}`).set(headers)).status, 204);
  assert.equal(deletedKeys.length, 1);
});

test("health endpoint returns a database status", async () => {
  const { app } = setup();
  assert.equal((await request(app).get("/api/health")).body.status, "ok");
});
