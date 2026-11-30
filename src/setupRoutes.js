
const express = require("express");
const bcrypt = require("bcryptjs");
const crypto = require("crypto");
const { z } = require("zod");
const { pool } = require("./db");

const router = express.Router();

const ownerSchema = z.object({
  fullName: z.string().trim().min(2).max(150),
  username: z.string().trim().min(3).max(50)
    .regex(/^[a-zA-Z0-9._-]+$/),
  password: z.string().min(8).max(72)
});

function verifySecret(provided, expected) {
  if (!provided || !expected) return false;

  const providedHash = crypto
    .createHash("sha256")
    .update(provided)
    .digest();

  const expectedHash = crypto
    .createHash("sha256")
    .update(expected)
    .digest();

  return crypto.timingSafeEqual(providedHash, expectedHash);
}

router.post("/owner", async (req, res, next) => {
  const expectedSecret = process.env.BOOTSTRAP_SECRET;
  const providedSecret = req.get("x-bootstrap-secret");

  if (!verifySecret(providedSecret, expectedSecret)) {
    return res.status(403).json({
      success: false,
      message: "Setup authorization failed."
    });
  }

  const validation = ownerSchema.safeParse(req.body);

  if (!validation.success) {
    return res.status(400).json({
      success: false,
      message: "Please provide valid owner details."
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

    // Prevent simultaneous owner account creation.
    await client.query(
      "SELECT pg_advisory_xact_lock(817263)"
    );

    const existingOwner = await client.query(
      "SELECT id FROM users WHERE role = 'owner' LIMIT 1"
    );

    if (existingOwner.rowCount > 0) {
      await client.query("ROLLBACK");

      return res.status(409).json({
        success: false,
        message: "An owner account already exists."
      });
    }

    const passwordHash = await bcrypt.hash(password, 12);

    const result = await client.query(
      `INSERT INTO users
       (full_name, username, password_hash, role)
       VALUES ($1, $2, $3, 'owner')
       RETURNING id, full_name, username, role`,
      [fullName, username, passwordHash]
    );

    const owner = result.rows[0];

    await client.query(
      `INSERT INTO audit_logs
       (user_id, action, description)
       VALUES ($1, $2, $3)`,
      [owner.id, "OWNER_CREATED", "Initial owner account created."]
    );

    await client.query("COMMIT");

    return res.status(201).json({
      success: true,
      message: "Owner account created successfully.",
      user: {
        id: owner.id,
        fullName: owner.full_name,
        username: owner.username,
        role: owner.role
      }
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

module.exports = router;
