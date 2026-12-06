require('dotenv').config();
const { Pool } = require('pg');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});

pool
  .connect()
  .then((client) => {
    console.log('Conexión a PostgreSQL exitosa');
    client.release();
  })
  .catch((err) => {
    console.error('Error al conectar a PostgreSQL:', err.message);
  });

module.exports = pool;
