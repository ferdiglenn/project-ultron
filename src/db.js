
const { Pool } = require("pg");

// Check that the Supabase connection string exists
if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL is not configured.");
}

// Create PostgreSQL connection pool
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,

  // SSL connection for Supabase
  ssl: {
    rejectUnauthorized: false
  },

  // Connection pool settings
  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000
});

// Handle unexpected database connection errors
pool.on("error", (error) => {
  console.error("Unexpected database error:", error.message);
});

// Reusable database query function
async function query(text, params = []) {
  return pool.query(text, params);
}

// Close database connections gracefully
async function closeDatabase() {
  await pool.end();
}

// Export database functions
module.exports = {
  pool,
  query,
  closeDatabase
};
