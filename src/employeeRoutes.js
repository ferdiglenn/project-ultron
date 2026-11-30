
const express = require("express");
const bcrypt = require("bcryptjs");
const { z } = require("zod");
const { pool, query } = require("./db");
const { requireAuth, requireRole } = require("./auth");

const router = express.Router();

// All employee-management functions require an owner account.
router.use(requireAuth, requireRole("owner"));

const employeeSchema = z.object({
  fullName: z.string().trim().min(2).max(150),
  username: z.string().trim().min(3).max(50)
    .regex(/^[a-zA-Z0-9._-]+$/),
  password: z.string().min(8).max(72)
});

const updateSchema = z.object({
  fullName: z.string().trim().min(2).max(150).optional(),
  username: z.string().trim().min(3).max(50)
    .regex(/^[a-zA-Z0-9._-]+$/).optional(),
  isActive: z.boolean().optional()
}).refine(data => Object.keys(data).length > 0);

const passwordSchema = z.object({
  password: z.string().min(8).max(72)
});

// GET ALL EMPLOYEES
router.get("/", async (req, res, next) => {
  try {
    const result = await query(
      `SELECT id, full_name, username, is_active, created_at
       FROM users
       WHERE role = 'employee'
       ORDER BY full_name ASC`
    );

    res.json({
      success: true,
      employees: result.rows
    });
  } catch (error) {
    next(error);
  }
});

// CREATE EMPLOYEE
router.post("/", async (req, res, next) => {
  const validation = employeeSchema.safeParse(req.body);

  if (!validation.success) {
    return res.status(400).json({
      success: false,
      message: "Please provide valid employee details."
    });
  }

  const { fullName, username, password } = validation.data;

  if (Buffer.byteLength(password, "utf8") > 72) {
    return res.status(400).json({
      success: false,
      message: "Password is too long."
    });
  }

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const passwordHash = await bcrypt.hash(password, 12);

    const result = await client.query(
      `INSERT INTO users
       (full_name, username, password_hash, role)
       VALUES ($1, $2, $3, 'employee')
       RETURNING id, full_name, username, role, is_active`,
      [fullName, username, passwordHash]
    );

    const employee = result.rows[0];

    await client.query(
      `INSERT INTO audit_logs (user_id, action, description)
       VALUES ($1, $2, $3)`,
      [
        req.user.id,
        "EMPLOYEE_CREATED",
        `Created employee account: ${employee.username}`
      ]
    );

    await client.query("COMMIT");

    res.status(201).json({
      success: true,
      message: "Employee account created successfully.",
      employee
    });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});

    if (error.code === "23505") {
      return res.status(409).json({
        success: false,
        message: "That username is already in use."
      });
    }

    next(error);
  } finally {
    client.release();
  }
});

// UPDATE EMPLOYEE DETAILS OR ACCOUNT STATUS
router.patch("/:id", async (req, res, next) => {
  if (!/^[1-9]\d*$/.test(req.params.id)) {
    return res.status(400).json({
      success: false,
      message: "Invalid employee ID."
    });
  }

  const validation = updateSchema.safeParse(req.body);

  if (!validation.success) {
    return res.status(400).json({
      success: false,
      message: "Please provide valid employee information."
    });
  }

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const existing = await client.query(
      `SELECT id, full_name, username, is_active
       FROM users
       WHERE id = $1 AND role = 'employee'
       FOR UPDATE`,
      [req.params.id]
    );

    if (existing.rowCount === 0) {
      await client.query("ROLLBACK");

      return res.status(404).json({
        success: false,
        message: "Employee account not found."
      });
    }

    const oldEmployee = existing.rows[0];
    const changes = validation.data;

    const result = await client.query(
      `UPDATE users
       SET full_name = $1,
           username = $2,
           is_active = $3
       WHERE id = $4 AND role = 'employee'
       RETURNING id, full_name, username, is_active`,
      [
        changes.fullName ?? oldEmployee.full_name,
        changes.username ?? oldEmployee.username,
        changes.isActive ?? oldEmployee.is_active,
        req.params.id
      ]
    );

    if (changes.isActive === false) {
      await client.query(
        `UPDATE user_sessions
         SET revoked_at = NOW()
         WHERE user_id = $1 AND revoked_at IS NULL`,
        [req.params.id]
      );
    }

    await client.query(
      `INSERT INTO audit_logs (user_id, action, description)
       VALUES ($1, $2, $3)`,
      [
        req.user.id,
        "EMPLOYEE_UPDATED",
        `Updated employee account: ${oldEmployee.username}`
      ]
    );

    await client.query("COMMIT");

    res.json({
      success: true,
      message: "Employee account updated successfully.",
      employee: result.rows[0]
    });
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});

    if (error.code === "23505") {
      return res.status(409).json({
        success: false,
        message: "That username is already in use."
      });
    }

    next(error);
  } finally {
    client.release();
  }
});

// RESET EMPLOYEE PASSWORD
router.post("/:id/reset-password", async (req, res, next) => {
  if (!/^[1-9]\d*$/.test(req.params.id)) {
    return res.status(400).json({
      success: false,
      message: "Invalid employee ID."
    });
  }

  const validation = passwordSchema.safeParse(req.body);

  if (!validation.success) {
    return res.status(400).json({
      success: false,
      message: "Password must contain at least 8 characters."
    });
  }

  const password = validation.data.password;

  if (Buffer.byteLength(password, "utf8") > 72) {
    return res.status(400).json({
      success: false,
      message: "Password is too long."
    });
  }

  try {
    const passwordHash = await bcrypt.hash(password, 12);

    const result = await query(
      `UPDATE users
       SET password_hash = $1,
           failed_login_attempts = 0,
           locked_until = NULL
       WHERE id = $2 AND role = 'employee'
       RETURNING id, username`,
      [passwordHash, req.params.id]
    );

    if (result.rowCount === 0) {
      return res.status(404).json({
        success: false,
        message: "Employee account not found."
      });
    }

    await query(
      `UPDATE user_sessions
       SET revoked_at = NOW()
       WHERE user_id = $1 AND revoked_at IS NULL`,
      [req.params.id]
    );

    await query(
      `INSERT INTO audit_logs (user_id, action, description)
       VALUES ($1, $2, $3)`,
      [
        req.user.id,
        "EMPLOYEE_PASSWORD_RESET",
        `Reset password for employee: ${result.rows[0].username}`
      ]
    );

    res.json({
      success: true,
      message: "Employee password reset successfully."
    });
  } catch (error) {
    next(error);
  }
});

module.exports = router;
