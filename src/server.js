
require("dotenv").config();

const express = require("express");
const helmet = require("helmet");
const cors = require("cors");

const app = express();

// Basic application settings
app.disable("x-powered-by");

app.use(helmet());

app.use(express.json({ limit: "1mb" }));

// Allow requests from our configured frontend
app.use(
  cors({
    origin: process.env.APP_ORIGIN || "http://localhost:3000",
    credentials: true
  })
);

// Test route
app.get("/", (req, res) => {
  res.json({
    success: true,
    message: "Project Ultron API is running."
  });
});

// Health check
app.get("/api/health", (req, res) => {
  res.status(200).json({
    success: true,
    status: "healthy",
    application: "Project Ultron"
  });
});

// Handle unknown routes
app.use((req, res) => {
  res.status(404).json({
    success: false,
    message: "The requested resource was not found."
  });
});

// General error handler
app.use((err, req, res, next) => {
  console.error(err);

  res.status(500).json({
    success: false,
    message: "An unexpected server error occurred."
  });
});

// Start server
const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log(`Project Ultron running on port ${PORT}`);
});
