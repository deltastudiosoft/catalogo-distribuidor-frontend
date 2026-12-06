require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const pool = require('./src/db');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());

// Servir las imágenes locales
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

// SERVIR EL FRONTEND EN LA RAÍZ DIRECTAMENTE
app.use(express.static(path.join(__dirname, 'public')));

// API de productos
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

// Ruta comodín para el frontend (SPA)
// Esto atrapa cualquier ruta que no sea de la API y devuelve el index.html
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// AQUÍ ESTÁ EL CAMBIO: Añadimos '0.0.0.0'
app.listen(PORT, '0.0.0.0', () => {
  console.log(`Servidor escuchando en el puerto ${PORT}`);
  console.log(`Catálogo disponible en http://localhost:${PORT}`);
});