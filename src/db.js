
const { Pool } = require("pg");
const fs = require("fs");

// Check database connection string
if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL is not configured.");
}

// Read Supabase SSL certificate from Render Secret Files
const caCertificate = fs.readFileSync(
  "/etc/secrets/supabase-ca.crt",
  "utf8"
);

// Create PostgreSQL connection pool
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,

  ssl: {
    ca: caCertificate,
    rejectUnauthorized: true
  },

  max: 10,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000
});

// Handle unexpected database errors
pool.on("error", (error) => {
  console.error("Unexpected database error:", error.message);
});

// Reusable database query function
async function query(text, params = []) {
  return pool.query(text, params);
}

// Close database connections
async function closeDatabase() {
  await pool.end();
}

module.exports = {
  pool,
  query,
  closeDatabase
};
