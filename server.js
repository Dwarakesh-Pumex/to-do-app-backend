const express = require("express");
const { Pool } = require("pg");
const { S3Client, PutObjectCommand, GetObjectCommand, HeadObjectCommand, DeleteObjectCommand } = require("@aws-sdk/client-s3");
const { getSignedUrl } = require("@aws-sdk/s3-request-presigner");
const { randomUUID } = require("crypto");

const pool = new Pool({
  host: process.env.DB_HOST,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
  port: 5432,
  ssl: { rejectUnauthorized: false },
});

const app = express();
app.use(express.json());
const bucket = process.env.S3_BUCKET;
const s3 = new S3Client({
  region: process.env.AWS_REGION || "us-east-1",
  ...(process.env.S3_ENDPOINT ? { endpoint: process.env.S3_ENDPOINT, forcePathStyle: true } : {}),
});
const IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"];
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const validId = (id) => UUID_RE.test(id);

async function todoExists(id) {
  const { rowCount } = await pool.query("SELECT 1 FROM todos WHERE id = $1", [id]);
  return rowCount > 0;
}

async function imageDtos(todoId) {
  const { rows } = await pool.query("SELECT * FROM todo_images WHERE todo_id = $1 ORDER BY created_at", [todoId]);
  return Promise.all(rows.map(async (image) => ({
    id: image.id,
    name: image.file_name,
    contentType: image.content_type,
    url: await getSignedUrl(s3, new GetObjectCommand({ Bucket: bucket, Key: image.object_key }), { expiresIn: 3600 }),
  })));
}

const toDto = (r) => ({
  id: r.id,
  title: r.title,
  done: r.done,
  createdAt: r.created_at,
});

app.get("/api/health", async (req, res) => {
  try {
    await pool.query("SELECT 1");
    res.json({ status: "ok" });
  } catch {
    res.status(503).json({ status: "db unavailable" });
  }
});

app.get("/api/todos", async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      "SELECT * FROM todos ORDER BY created_at DESC",
    );
    res.json(await Promise.all(rows.map(async (row) => ({ ...toDto(row), images: await imageDtos(row.id) }))));
  } catch (e) {
    next(e);
  }
});

app.post("/api/todos", async (req, res, next) => {
  try {
    const title = (req.body.title || "").trim();
    if (!title) return res.status(400).json({ error: "title is required" });
    const { rows } = await pool.query(
      "INSERT INTO todos (title) VALUES ($1) RETURNING *",
      [title],
    );
    res.status(201).json({ ...toDto(rows[0]), images: [] });
  } catch (e) {
    next(e);
  }
});

app.patch("/api/todos/:id", async (req, res, next) => {
  try {
    if (!validId(req.params.id))
      return res.status(400).json({ error: "invalid id" });
    const done = typeof req.body.done === "boolean" ? req.body.done : null;
    const title =
      typeof req.body.title === "string" && req.body.title.trim()
        ? req.body.title.trim()
        : null;
    const { rows } = await pool.query(
      `UPDATE todos
         SET done = COALESCE($1, done),
             title = COALESCE($2, title)
       WHERE id = $3
       RETURNING *`,
      [done, title, req.params.id],
    );
    if (!rows.length) return res.status(404).json({ error: "not found" });
    res.json(toDto(rows[0]));
  } catch (e) {
    next(e);
  }
});

// The browser uploads directly to S3. The API only signs a short-lived PUT URL.
app.post("/api/todos/:id/images/presign", async (req, res, next) => {
  try {
    if (!validId(req.params.id)) return res.status(400).json({ error: "invalid id" });
    if (!bucket) return res.status(503).json({ error: "image storage is not configured" });
    if (!(await todoExists(req.params.id))) return res.status(404).json({ error: "todo not found" });
    const { fileName, contentType, size } = req.body;
    if (typeof fileName !== "string" || !fileName.trim() || !IMAGE_TYPES.includes(contentType) || !Number.isInteger(size) || size < 1 || size > MAX_IMAGE_BYTES) {
      return res.status(400).json({ error: "use a JPEG, PNG, WebP, or GIF image up to 10 MB" });
    }
    const imageId = randomUUID();
    const key = `todos/${req.params.id}/${imageId}`;
    const uploadUrl = await getSignedUrl(s3, new PutObjectCommand({ Bucket: bucket, Key: key, ContentType: contentType }), { expiresIn: 300 });
    res.json({ imageId, key, uploadUrl });
  } catch (e) { next(e); }
});

app.post("/api/todos/:id/images", async (req, res, next) => {
  try {
    if (!validId(req.params.id)) return res.status(400).json({ error: "invalid id" });
    if (!bucket) return res.status(503).json({ error: "image storage is not configured" });
    if (!(await todoExists(req.params.id))) return res.status(404).json({ error: "todo not found" });
    const { imageId, key, fileName, contentType, size } = req.body;
    if (!UUID_RE.test(imageId || "") || key !== `todos/${req.params.id}/${imageId}` || typeof fileName !== "string" || !IMAGE_TYPES.includes(contentType) || !Number.isInteger(size) || size < 1 || size > MAX_IMAGE_BYTES) {
      return res.status(400).json({ error: "invalid image metadata" });
    }
    const uploaded = await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    if (uploaded.ContentLength !== size || uploaded.ContentLength > MAX_IMAGE_BYTES || uploaded.ContentType !== contentType) {
      return res.status(400).json({ error: "uploaded image does not match its declared type or size" });
    }
    await pool.query("INSERT INTO todo_images (id, todo_id, object_key, file_name, content_type, size_bytes) VALUES ($1, $2, $3, $4, $5, $6)", [imageId, req.params.id, key, fileName.slice(0, 255), contentType, size]);
    res.status(201).json({ id: imageId, name: fileName, contentType });
  } catch (e) { next(e); }
});

app.delete("/api/todos/:id/images/:imageId", async (req, res, next) => {
  try {
    if (!validId(req.params.id) || !validId(req.params.imageId)) return res.status(400).json({ error: "invalid id" });
    if (!bucket) return res.status(503).json({ error: "image storage is not configured" });
    const { rows } = await pool.query("SELECT object_key FROM todo_images WHERE id = $1 AND todo_id = $2", [req.params.imageId, req.params.id]);
    if (!rows.length) return res.status(404).json({ error: "image not found" });
    await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: rows[0].object_key }));
    await pool.query("DELETE FROM todo_images WHERE id = $1 AND todo_id = $2", [req.params.imageId, req.params.id]);
    res.status(204).end();
  } catch (e) { next(e); }
});

app.delete("/api/todos/:id", async (req, res, next) => {
  try {
    if (!validId(req.params.id))
      return res.status(400).json({ error: "invalid id" });
    if (bucket) {
      const { rows: images } = await pool.query("SELECT object_key FROM todo_images WHERE todo_id = $1", [req.params.id]);
      await Promise.all(images.map(({ object_key }) => s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: object_key }))));
    }
    const result = await pool.query("DELETE FROM todos WHERE id = $1", [
      req.params.id,
    ]);
    if (!result.rowCount) return res.status(404).json({ error: "not found" });
    res.status(204).end();
  } catch (e) {
    next(e);
  }
});

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: "server error" });
});

async function start() {
  console.log("Secrets Manager verification:", {
    apiKeyLoaded: Boolean(process.env.API_KEY),
    environment: process.env.ENVIRONMENT,
  });

  // create the table on first run
  await pool.query(`
    CREATE TABLE IF NOT EXISTS todos (
      id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      title      TEXT NOT NULL,
      done       BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS todo_images (
      id UUID PRIMARY KEY,
      todo_id UUID NOT NULL REFERENCES todos(id) ON DELETE CASCADE,
      object_key TEXT NOT NULL UNIQUE,
      file_name TEXT NOT NULL,
      content_type TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);

  const server = app.listen(3000, () =>
    console.log("Backend listening on :3000"),
  );

  const shutdown = () =>
    server.close(async () => {
      await pool.end();
      process.exit(0);
    });
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

start().catch((e) => {
  console.error("Startup failed:", e.message);
  process.exit(1);
});
