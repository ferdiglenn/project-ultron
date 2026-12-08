
const express = require("express");
const { query } = require("./db");
const { requireAuth } = require("./auth");

const router = express.Router();

router.use(requireAuth);

// GET AUDIT TRAIL
// Read-only access to recorded system activities.
router.get("/", async (req, res, next) => {
  try {
    const result = await query(
      `SELECT
         a.id,
         a.user_id,
         u.full_name AS user_name,
         a.action,
         a.description,
         a.created_at
       FROM audit_logs a
       LEFT JOIN users u ON u.id = a.user_id
       ORDER BY a.created_at DESC, a.id DESC`
    );

    res.json({
      success: true,
      auditLogs: result.rows
    });
  } catch (error) {
    next(error);
  }
});

module.exports = router;
