const { Pool } = require('pg');

// Load environment variables
require('dotenv').config();

// Database configuration using environment variables
const dbConfig = {
  host: process.env.DB_HOST,
  port: parseInt(process.env.DB_PORT) || 5432,
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME
};

// Create connection pool
const pool = new Pool(dbConfig);

// Test connection function
async function testConnection() {
  console.log('Testing database connection...');
  const client = await pool.connect();
  try {
    const result = await client.query('SELECT NOW()');
    console.log('✓ Database connection successful!');
    console.log('  Server time:', result.rows[0].now);
    return true;
  } catch (error) {
    console.error('✗ Database connection failed:', error.message);
    return false;
  } finally {
    client.release();
  }
}

// Export pool and test function
module.exports = {
  pool,
  testConnection,
  dbConfig
};