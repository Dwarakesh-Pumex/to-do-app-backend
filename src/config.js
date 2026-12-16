
const parseInteger = (value, fallback, min, max) => {
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed >= min && parsed <= max
    ? parsed
    : fallback;
};

// Build PostgreSQL connection URL from individual environment variables.
function buildDatabaseUrl(env) {
  // Preserve direct DATABASE_URL support for existing environments.
  if (env.DATABASE_URL) return env.DATABASE_URL;

  // Preserve test database configuration.
  if (env.NODE_ENV === "test") {
    return env.TEST_DATABASE_URL;
  }

  const { DB_HOST, DB_NAME, DB_USER, DB_PASSWORD } = env;

  if (!DB_HOST || !DB_NAME || !DB_USER || !DB_PASSWORD) {
    return undefined;
  }

  const DB_PORT = env.DB_PORT || "5432";

  const username = encodeURIComponent(DB_USER);
  const password = encodeURIComponent(DB_PASSWORD);

  return `postgresql://${username}:${password}@${DB_HOST}:${DB_PORT}/${DB_NAME}`;
}

function loadConfig(env = process.env) {
  const production = env.NODE_ENV === "production";

  return {
    nodeEnv: env.NODE_ENV || "development",
    port: parseInteger(env.PORT, 5000, 1, 65535),
    trustProxy:
      env.TRUST_PROXY === "true"
        ? true
        : parseInteger(env.TRUST_PROXY, 0, 0, 10),

    databaseUrl: buildDatabaseUrl(env),

    jwtAccessSecret: env.JWT_ACCESS_SECRET,
    accessTokenMinutes: parseInteger(env.ACCESS_TOKEN_MINUTES, 15, 1, 60),
    refreshTokenDays: parseInteger(env.REFRESH_TOKEN_DAYS, 30, 1, 90),

    frontendOrigins: (env.FRONTEND_URL || "http://localhost:5173")
      .split(",")
      .map((origin) => origin.trim())
      .filter(Boolean),

    cookieSameSite: (env.COOKIE_SAME_SITE || "lax").toLowerCase(),
    cookieDomain: env.COOKIE_DOMAIN || undefined,

    s3Bucket: env.S3_BUCKET || undefined,
    awsRegion: env.AWS_REGION || "ap-southeast-2",

    isProduction: production,
  };
}

function assertRuntimeConfig(config) {
  if (!config.databaseUrl) {
    throw new Error(
      "DATABASE_URL or DB_HOST, DB_NAME, DB_USER and DB_PASSWORD are required"
    );
  }

  if (!config.jwtAccessSecret || config.jwtAccessSecret.length < 32) {
    throw new Error("JWT_ACCESS_SECRET must be at least 32 characters");
  }

  if (!["lax", "strict", "none"].includes(config.cookieSameSite)) {
    throw new Error("COOKIE_SAME_SITE must be lax, strict, or none");
  }

  if (config.cookieSameSite === "none" && !config.isProduction) {
    throw new Error("COOKIE_SAME_SITE=none requires NODE_ENV=production");
  }
}

module.exports = { loadConfig, assertRuntimeConfig };
