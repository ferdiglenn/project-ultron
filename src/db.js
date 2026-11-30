
const { Pool } = require("pg");

if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL is not configured.");
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,

  // Supabase requires SSL for hosted database connections.
  ssl:
    process.env.NODE_ENV === "production"
      ? { rejectUnauthorized: true }
      : false,

  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000
});

// Log unexpected database connection errors.
pool.on("error", (error) => {
  console.error("Unexpected database error:", error.message);
});

// Reusable database query function.
async function query(text, params) {
  return pool.query(text, params);
}

// Close database connections gracefully.
async function closeDatabase() {
  await pool.end();
}

module.exports = {
  pool,
  query,
  closeDatabase
};
