const jwt = require("jsonwebtoken");
const { unauthorized } = require("./errors");

function createAuthenticate(config) {
  return (req, res, next) => {
    const header = req.get("authorization") || "";
    const [scheme, token] = header.split(" ");
    if (scheme !== "Bearer" || !token) return next(unauthorized());
    try {
      const payload = jwt.verify(token, config.jwtAccessSecret, {
        algorithms: ["HS256"],
        issuer: "taskflow-api",
        audience: "taskflow-client",
      });
      if (typeof payload.sub !== "string") return next(unauthorized());
      req.user = { id: payload.sub, email: payload.email };
      return next();
    } catch {
      return next(unauthorized());
    }
  };
}

module.exports = { createAuthenticate };
