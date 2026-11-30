
const crypto = require("crypto");
const { query } = require("./db");

// Generate a secure random session token
function generateSessionToken() {
  return crypto.randomBytes(32).toString("hex");
}

// Store only the SHA-256 hash of the session token
function hashSessionToken(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

// Read the session token from the browser cookie
function getSessionToken(req) {
  const cookies = req.headers.cookie || "";

  const sessionCookie = cookies
    .split(";")
    .map((cookie) => cookie.trim())
    .find((cookie) => cookie.startsWith("ultron_session="));

  return sessionCookie
    ? decodeURIComponent(sessionCookie.substring("ultron_session=".length))
    : null;
}

// Set a secure session cookie
function setSessionCookie(res, token) {
  const secure = process.env.NODE_ENV === "production" ? " Secure;" : "";

  res.setHeader(
    "Set-Cookie",
    `ultron_session=${encodeURIComponent(token)}; HttpOnly;${secure} SameSite=Lax; Path=/; Max-Age=600`
  );
}

// Clear the session cookie
function clearSessionCookie(res) {
  const secure = process.env.NODE_ENV === "production" ? " Secure;" : "";

  res.setHeader(
    "Set-Cookie",
    `ultron_session=; HttpOnly;${secure} SameSite=Lax; Path=/; Max-Age=0`
  );
}

// Require an authenticated user
async function requireAuth(req, res, next) {
  try {
    const token = getSessionToken(req);

    if (!token || !/^[a-f0-9]{64}$/i.test(token)) {
      return res.status(401).json({
        success: false,
        message: "Authentication required."
      });
    }

    const tokenHash = hashSessionToken(token);

    const result = await query(
      `UPDATE user_sessions
       SET last_activity_at = NOW(),
           expires_at = NOW() + INTERVAL '10 minutes'
       WHERE token_hash = $1
         AND revoked_at IS NULL
         AND expires_at > NOW()
       RETURNING user_id`,
      [tokenHash]
    );

    if (result.rowCount === 0) {
      clearSessionCookie(res);

      return res.status(401).json({
        success: false,
        message: "Your session has expired. Please log in again."
      });
    }

    const userResult = await query(
      `SELECT id, full_name, username, role
       FROM users
       WHERE id = $1
         AND is_active = TRUE`,
      [result.rows[0].user_id]
    );

    if (userResult.rowCount === 0) {
      clearSessionCookie(res);

      return res.status(401).json({
        success: false,
        message: "Your account is unavailable."
      });
    }

    req.user = userResult.rows[0];

    next();
  } catch (error) {
    next(error);
  }
}

// Restrict access to specific roles
function requireRole(...allowedRoles) {
  return (req, res, next) => {
    if (!req.user) {
      return res.status(401).json({
        success: false,
        message: "Authentication required."
      });
    }

    if (!allowedRoles.includes(req.user.role)) {
      return res.status(403).json({
        success: false,
        message: "You do not have permission to access this resource."
      });
    }

    next();
  };
}

module.exports = {
  generateSessionToken,
  hashSessionToken,
  getSessionToken,
  setSessionCookie,
  clearSessionCookie,
  requireAuth,
  requireRole
};
