
const express = require("express");
const bcrypt = require("bcryptjs");
const crypto = require("crypto");
const rateLimit = require("express-rate-limit");
const { z } = require("zod");

const { pool, query } = require("./db");

const {
  generateSessionToken,
  hashSessionToken,
  setSessionCookie,
  clearSessionCookie,
  requireAuth,
  requireRole
} = require("./auth");

const router = express.Router();

const loginSchema = z.object({
  username: z.string().trim().min(1).max(50),
  password: z.string().min(1).max(128)
});

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: {
    success: false,
    message: "Too many login attempts. Please try again later."
  }
});

const emailTestLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 3,
  standardHeaders: "draft-7",
  legacyHeaders: false
});

// LOGIN
router.post("/login", loginLimiter, async (req, res, next) => {
  const validation = loginSchema.safeParse(req.body);

  if (!validation.success) {
    return res.status(400).json({
      success: false,
      message: "Please provide a valid username and password."
    });
  }

  const { username, password } = validation.data;
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const result = await client.query(
      `SELECT id, full_name, username, password_hash,
              role, is_active, failed_login_attempts, locked_until
       FROM users
       WHERE username = $1
       FOR UPDATE`,
      [username]
    );

    if (result.rowCount === 0) {
      await client.query("ROLLBACK");

      return res.status(401).json({
        success: false,
        message: "Invalid username or password."
      });
    }

    const user = result.rows[0];

    if (!user.is_active) {
      await client.query("ROLLBACK");

      return res.status(401).json({
        success: false,
        message: "Invalid username or password."
      });
    }

    if (user.locked_until && new Date(user.locked_until) > new Date()) {
      await client.query("ROLLBACK");

      return res.status(423).json({
        success: false,
        message: "Account temporarily locked. Please try again later."
      });
    }

    const passwordMatches = await bcrypt.compare(
      password,
      user.password_hash
    );

    if (!passwordMatches) {
      const attempts = user.failed_login_attempts + 1;
      const isLocked = attempts >= 5;

      await client.query(
        `UPDATE users
         SET failed_login_attempts = $1,
             locked_until = CASE
               WHEN $2 THEN NOW() + INTERVAL '30 minutes'
               ELSE NULL
             END
         WHERE id = $3`,
        [isLocked ? 0 : attempts, isLocked, user.id]
      );

      await client.query(
        `INSERT INTO audit_logs (user_id, action, description)
         VALUES ($1, $2, $3)`,
        [
          user.id,
          isLocked ? "ACCOUNT_LOCKED" : "LOGIN_FAILED",
          isLocked
            ? "Account locked after repeated failed login attempts."
            : "Failed login attempt."
        ]
      );

      await client.query("COMMIT");

      return res.status(isLocked ? 423 : 401).json({
        success: false,
        message: isLocked
          ? "Too many failed attempts. Your account is locked for 30 minutes."
          : "Invalid username or password."
      });
    }

    const sessionToken = generateSessionToken();
    const tokenHash = hashSessionToken(sessionToken);

    await client.query(
      `UPDATE users
       SET failed_login_attempts = 0,
           locked_until = NULL
       WHERE id = $1`,
      [user.id]
    );

    await client.query(
      `INSERT INTO user_sessions
       (user_id, token_hash, expires_at)
       VALUES ($1, $2, NOW() + INTERVAL '10 minutes')`,
      [user.id, tokenHash]
    );

    await client.query(
      `INSERT INTO audit_logs (user_id, action, description)
       VALUES ($1, $2, $3)`,
      [user.id, "LOGIN_SUCCESS", "User logged in successfully."]
    );

    await client.query("COMMIT");

    setSessionCookie(res, sessionToken);

    return res.status(200).json({
      success: true,
      message: "Login successful.",
      user: {
        id: user.id,
        fullName: user.full_name,
        username: user.username,
        role: user.role
      }
    });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    next(error);
  } finally {
    client.release();
  }
});

// TEMPORARY RESEND EMAIL TEST — OWNER ONLY
router.post(
  "/test-email",
  requireAuth,
  requireRole("owner"),
  emailTestLimiter,
  async (req, res, next) => {
    try {
      if (!process.env.RESEND_API_KEY) {
        return res.status(503).json({
          success: false,
          message: "Email service is not configured."
        });
      }

      const result = await query(
        `SELECT email FROM users
         WHERE id = $1
           AND role = 'owner'
           AND is_active = TRUE`,
        [req.user.id]
      );

      const recipient = result.rows[0]?.email;

      if (!recipient) {
        return res.status(400).json({
          success: false,
          message: "No recovery email is configured."
        });
      }

      const response = await fetch(
        "https://api.resend.com/emails",
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
            "Content-Type": "application/json"
          },
          body: JSON.stringify({
            from: "Project Ultron <onboarding@resend.dev>",
            to: [recipient],
            subject: "Project Ultron email delivery test",
            text: "This is a test email from Project Ultron. Email delivery is working."
          })
        }
      );

      const data = await response.json();

      if (!response.ok) {
        console.error("Resend error:", data);

        return res.status(502).json({
          success: false,
          message: "The email provider could not send the test email."
        });
      }

      return res.status(200).json({
        success: true,
        message: "Test email accepted by Resend."
      });
    } catch (error) {
      next(error);
    }
  }
);

// LOGOUT
router.post("/logout", requireAuth, async (req, res, next) => {
  try {
    const token = require("./auth").getSessionToken(req);
    const tokenHash = hashSessionToken(token);

    await query(
      `UPDATE user_sessions
       SET revoked_at = NOW()
       WHERE token_hash = $1
         AND revoked_at IS NULL`,
      [tokenHash]
    );

    await query(
      `INSERT INTO audit_logs (user_id, action, description)
       VALUES ($1, $2, $3)`,
      [req.user.id, "LOGOUT", "User logged out."]
    );

    clearSessionCookie(res);

    return res.status(200).json({
      success: true,
      message: "Logout successful."
    });
  } catch (error) {
    next(error);
  }
});

// CURRENT USER
router.get("/me", requireAuth, (req, res) => {
  res.status(200).json({
    success: true,
    user: {
      id: req.user.id,
      fullName: req.user.full_name,
      username: req.user.username,
      role: req.user.role
    }
  });
});

module.exports = router;
