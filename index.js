require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const pool = require('./src/db');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));
app.use('/app', express.static(path.join(__dirname, 'public')));

app.get('/', (req, res) => {
  res.send('API del catálogo funcionando correctamente');
});

app.get('/api/products', async (req, res) => {
  const { search } = req.query;
  const params = [];
  let query = `
    SELECT
      p.id,
      p.name,
      p.description,
      p.price,
      p.image_url,
      p.category_id,
      c.name AS category_name,
      p.is_active,
      p.stock,
      p.created_at,
      p.updated_at
    FROM products p
    LEFT JOIN categories c ON c.id = p.category_id
    WHERE p.is_active = true
  `;

  if (search && search.trim() !== '') {
    params.push(`%${search.trim()}%`);
    query += ` AND (p.name ILIKE $1 OR p.description ILIKE $1)`;
  }

  query += ' ORDER BY p.created_at DESC';

  try {
    const { rows } = await pool.query(query, params);
    res.json(rows);
  } catch (err) {
    console.error('Error al obtener productos:', err.message);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

app.listen(PORT, () => {
  console.log(`Servidor escuchando en el puerto ${PORT}`);
  console.log(`Interfaz disponible en http://localhost:${PORT}/app`);
});
