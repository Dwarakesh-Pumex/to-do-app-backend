const { ZodError } = require("zod");

class ApiError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const badRequest = (message = "Invalid request", details) => new ApiError(400, "validation_error", message, details);
const notFound = (resource = "Resource") => new ApiError(404, "not_found", `${resource} not found`);
const unauthorized = () => new ApiError(401, "unauthorized", "Authentication required");

function asyncHandler(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

function parse(schema, input) {
  const result = schema.safeParse(input);
  if (!result.success) {
    throw badRequest("Request validation failed", result.error.issues.map(({ path, message }) => ({ path: path.join("."), message })));
  }
  return result.data;
}

function errorHandler(err, req, res, next) { // eslint-disable-line no-unused-vars
  if (res.headersSent) return next(err);
  if (err instanceof ApiError) {
    return res.status(err.status).json({ error: { code: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) } });
  }
  if (err instanceof ZodError) {
    return res.status(400).json({ error: { code: "validation_error", message: "Request validation failed" } });
  }
  if (err?.code === "P2002") {
    return res.status(409).json({ error: { code: "conflict", message: "A record with those details already exists" } });
  }
  if (err?.code === "P2025") {
    return res.status(404).json({ error: { code: "not_found", message: "Resource not found" } });
  }
  if (err?.code === "P2003") {
    return res.status(400).json({ error: { code: "invalid_relation", message: "A related record is invalid" } });
  }
  if (err?.type === "entity.too.large") {
    return res.status(413).json({ error: { code: "payload_too_large", message: "Request body is too large" } });
  }
  if (err?.type === "entity.parse.failed") {
    return res.status(400).json({ error: { code: "invalid_json", message: "Request body must be valid JSON" } });
  }
  console.error("Unhandled API error:", err);
  return res.status(500).json({ error: { code: "internal_error", message: "An unexpected error occurred" } });
}

module.exports = { ApiError, asyncHandler, badRequest, notFound, unauthorized, parse, errorHandler };
