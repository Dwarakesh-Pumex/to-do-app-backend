const express = require("express");
const { Pool } = require("pg");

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

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const validId = (id) => UUID_RE.test(id);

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
    res.json(rows.map(toDto));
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
    res.status(201).json(toDto(rows[0]));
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

app.delete("/api/todos/:id", async (req, res, next) => {
  try {
    if (!validId(req.params.id))
      return res.status(400).json({ error: "invalid id" });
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
  // create the table on first run
  await pool.query(`
    CREATE TABLE IF NOT EXISTS todos (
      id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      title      TEXT NOT NULL,
      done       BOOLEAN NOT NULL DEFAULT FALSE,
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
