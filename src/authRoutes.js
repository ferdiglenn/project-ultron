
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

const forgotPasswordSchema = z.object({
  email: z.string().trim().email().max(254)
});

const resetPasswordSchema = z.object({
  token: z.string().length(64),
  newPassword: z.string().min(8).max(128)
});

const changePasswordSchema = z.object({
  currentPassword: z.string().min(1).max(128),
  newPassword: z.string().min(8).max(72)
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

const forgotPasswordLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 3,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: {
    success: false,
    message: "Too many recovery requests. Please try again later."
  }
});

const resetPasswordLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: {
    success: false,
    message: "Too many reset attempts. Please try again later."
  }
});

const changePasswordLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: {
    success: false,
    message: "Too many password change attempts. Please try again later."
  }
});

const passwordResetBaseUrl =
  process.env.APP_ORIGIN ||
  "https://project-ultron-api.onrender.com";

const resendSender =
  process.env.RESEND_FROM_EMAIL ||
  "Project Ultron <onboarding@resend.dev>";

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

// FORGOT PASSWORD
router.post(
  "/forgot-password",
  forgotPasswordLimiter,
  async (req, res, next) => {
    const validation = forgotPasswordSchema.safeParse(req.body);

    if (!validation.success) {
      return res.status(400).json({
        success: false,
        message: "Please provide a valid email address."
      });
    }

    const email = validation.data.email.toLowerCase();
    const client = await pool.connect();

    try {
      const result = await client.query(
        `SELECT id, email
         FROM users
         WHERE LOWER(email) = $1
           AND role = 'owner'
           AND is_active = TRUE
         LIMIT 1`,
        [email]
      );

      if (result.rowCount > 0) {
        const user = result.rows[0];

        const rawToken = crypto.randomBytes(32).toString("hex");
        const tokenHash = hashSessionToken(rawToken);

        await client.query("BEGIN");

        await client.query(
          `UPDATE password_reset_tokens
           SET used_at = NOW()
           WHERE user_id = $1
             AND used_at IS NULL`,
          [user.id]
        );

        await client.query(
          `INSERT INTO password_reset_tokens
           (user_id, token_hash, expires_at)
           VALUES ($1, $2, NOW() + INTERVAL '15 minutes')`,
          [user.id, tokenHash]
        );

        await client.query("COMMIT");

        const resetUrl =
          `${passwordResetBaseUrl}/reset-password.html?token=${rawToken}`;

        try {
          const emailResponse = await fetch(
            "https://api.resend.com/emails",
            {
              method: "POST",
              headers: {
                Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
                "Content-Type": "application/json"
              },
              body: JSON.stringify({
                from: resendSender,
                to: [user.email],
                subject: "Project Ultron - Password Reset",
                text:
                  `A password reset was requested for your Project Ultron account.\n\n` +
                  `Open this link to reset your password:\n${resetUrl}\n\n` +
                  `This link expires in 15 minutes and can only be used once.\n\n` +
                  `If you did not request this, you can ignore this email.`,
                html: `
                  <div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;color:#222;">
                    <h2>Project Ultron</h2>
                    <h3>Password Reset</h3>
                    <p>A password reset was requested for your owner account.</p>
                    <p>
                      <a href="${resetUrl}"
                         style="display:inline-block;padding:12px 20px;background:#222;color:#fff;text-decoration:none;border-radius:6px;">
                        Reset Password
                      </a>
                    </p>
                    <p>This link expires in 15 minutes and can only be used once.</p>
                    <p>If you did not request this, you can safely ignore this email.</p>
                  </div>
                `
              })
            }
          );

          if (!emailResponse.ok) {
            const errorData = await emailResponse.json().catch(() => ({}));

            console.error("Password reset email error:", errorData);

            await query(
              `UPDATE password_reset_tokens
               SET used_at = NOW()
               WHERE token_hash = $1
                 AND used_at IS NULL`,
              [tokenHash]
            );
          }
        } catch (emailError) {
          console.error("Password reset email failed:", emailError);

          await query(
            `UPDATE password_reset_tokens
             SET used_at = NOW()
             WHERE token_hash = $1
               AND used_at IS NULL`,
            [tokenHash]
          );
        }
      }

      return res.status(200).json({
        success: true,
        message:
          "If an eligible account matches that email, a password reset link will be sent."
      });
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      next(error);
    } finally {
      client.release();
    }
  }
);

// RESET PASSWORD
router.post(
  "/reset-password",
  resetPasswordLimiter,
  async (req, res, next) => {
    const validation = resetPasswordSchema.safeParse(req.body);

    if (!validation.success) {
      return res.status(400).json({
        success: false,
        message: "Please provide a valid reset token and a password of at least 8 characters."
      });
    }

    const { token, newPassword } = validation.data;
    const tokenHash = hashSessionToken(token);
    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      const tokenResult = await client.query(
        `SELECT id, user_id
         FROM password_reset_tokens
         WHERE token_hash = $1
           AND used_at IS NULL
           AND expires_at > NOW()
         FOR UPDATE`,
        [tokenHash]
      );

      if (tokenResult.rowCount === 0) {
        await client.query("ROLLBACK");

        return res.status(400).json({
          success: false,
          message: "This reset link is invalid, expired, or has already been used."
        });
      }

      const resetRecord = tokenResult.rows[0];

      const userResult = await client.query(
        `SELECT id, role, is_active
         FROM users
         WHERE id = $1
         FOR UPDATE`,
        [resetRecord.user_id]
      );

      if (
        userResult.rowCount === 0 ||
        userResult.rows[0].role !== "owner" ||
        !userResult.rows[0].is_active
      ) {
        await client.query("ROLLBACK");

        return res.status(400).json({
          success: false,
          message: "This reset link is invalid or unavailable."
        });
      }

      const passwordHash = await bcrypt.hash(newPassword, 12);

      await client.query(
        `UPDATE users
         SET password_hash = $1,
             failed_login_attempts = 0,
             locked_until = NULL
         WHERE id = $2`,
        [passwordHash, resetRecord.user_id]
      );

      await client.query(
        `UPDATE user_sessions
         SET revoked_at = NOW()
         WHERE user_id = $1
           AND revoked_at IS NULL`,
        [resetRecord.user_id]
      );

      await client.query(
        `UPDATE password_reset_tokens
         SET used_at = NOW()
         WHERE user_id = $1
           AND used_at IS NULL`,
        [resetRecord.user_id]
      );

      await client.query(
        `INSERT INTO audit_logs (user_id, action, description)
         VALUES ($1, $2, $3)`,
        [
          resetRecord.user_id,
          "PASSWORD_RESET",
          "Owner password was reset using an email recovery link."
        ]
      );

      await client.query("COMMIT");

      clearSessionCookie(res);

      return res.status(200).json({
        success: true,
        message: "Password reset successful. Please log in using your new password."
      });
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      next(error);
    } finally {
      client.release();
    }
  }
);

// CHANGE OWNER PASSWORD
router.post(
  "/change-password",
  changePasswordLimiter,
  requireAuth,
  requireRole("owner"),
  async (req, res, next) => {
    const validation = changePasswordSchema.safeParse(req.body);

    if (!validation.success) {
      return res.status(400).json({
        success: false,
        message: "Enter your current password and a new password of at least 8 characters."
      });
    }

    const { currentPassword, newPassword } = validation.data;

    if (Buffer.byteLength(newPassword, "utf8") > 72) {
      return res.status(400).json({
        success: false,
        message: "New password is too long."
      });
    }

    if (currentPassword === newPassword) {
      return res.status(400).json({
        success: false,
        message: "Your new password must be different from your current password."
      });
    }

    const client = await pool.connect();

    try {
      await client.query("BEGIN");

      const userResult = await client.query(
        `SELECT id, password_hash
         FROM users
         WHERE id = $1
           AND role = 'owner'
           AND is_active = TRUE
         FOR UPDATE`,
        [req.user.id]
      );

      if (userResult.rowCount === 0) {
        await client.query("ROLLBACK");

        return res.status(403).json({
          success: false,
          message: "Owner account is unavailable."
        });
      }

      const passwordMatches = await bcrypt.compare(
        currentPassword,
        userResult.rows[0].password_hash
      );

      if (!passwordMatches) {
        await client.query("ROLLBACK");

        return res.status(401).json({
          success: false,
          message: "Your current password is incorrect."
        });
      }

      const passwordHash = await bcrypt.hash(newPassword, 12);

      await client.query(
        `UPDATE users
         SET password_hash = $1,
             failed_login_attempts = 0,
             locked_until = NULL
         WHERE id = $2`,
        [passwordHash, req.user.id]
      );

      await client.query(
        `UPDATE user_sessions
         SET revoked_at = NOW()
         WHERE user_id = $1
           AND revoked_at IS NULL`,
        [req.user.id]
      );

      await client.query(
        `UPDATE password_reset_tokens
         SET used_at = NOW()
         WHERE user_id = $1
           AND used_at IS NULL`,
        [req.user.id]
      );

      await client.query(
        `INSERT INTO audit_logs (user_id, action, description)
         VALUES ($1, $2, $3)`,
        [
          req.user.id,
          "PASSWORD_CHANGED",
          "Owner changed their password from the authenticated workspace."
        ]
      );

      await client.query("COMMIT");

      clearSessionCookie(res);

      return res.status(200).json({
        success: true,
        message: "Password changed successfully. Please sign in again using your new password."
      });
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});

      next(error);
    } finally {
      client.release();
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
