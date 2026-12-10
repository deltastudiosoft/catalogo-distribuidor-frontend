require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const crypto = require('crypto');
const pool = require('./src/db');

const app = express();
const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';

app.use(cors());
app.use(express.json({ limit: '8mb' }));

// Imágenes antiguas en disco (si todavía las usas)
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));
// Frontend
app.use(express.static(path.join(__dirname, 'public')));

/* ============================================================
   ESQUEMA (se crea / actualiza solo al arrancar)
   ============================================================ */
async function ensureSchema() {
  await pool.query(`CREATE TABLE IF NOT EXISTS categories (
    id SERIAL PRIMARY KEY,
    name VARCHAR(100) NOT NULL
  )`);
  await pool.query(`CREATE TABLE IF NOT EXISTS products (
    id SERIAL PRIMARY KEY,
    name VARCHAR(200) NOT NULL,
    description TEXT,
    price NUMERIC(10,2) NOT NULL DEFAULT 0,
    image_url TEXT,
    category_id INTEGER REFERENCES categories(id),
    is_active BOOLEAN DEFAULT true,
    stock INTEGER DEFAULT 0,
    created_at TIMESTAMP DEFAULT NOW(),
    updated_at TIMESTAMP DEFAULT NOW()
  )`);
  const alters = [
    'ALTER TABLE products ADD COLUMN IF NOT EXISTS old_price NUMERIC(10,2)',
    'ALTER TABLE products ADD COLUMN IF NOT EXISTS wholesale_price NUMERIC(10,2)',
    'ALTER TABLE products ADD COLUMN IF NOT EXISTS wholesale_min INTEGER',
    'ALTER TABLE products ADD COLUMN IF NOT EXISTS featured BOOLEAN DEFAULT false',
    'ALTER TABLE products ADD COLUMN IF NOT EXISTS image_data BYTEA',
    'ALTER TABLE products ADD COLUMN IF NOT EXISTS image_mime TEXT',
    'ALTER TABLE products ADD COLUMN IF NOT EXISTS is_active BOOLEAN DEFAULT true',
    'ALTER TABLE products ADD COLUMN IF NOT EXISTS stock INTEGER DEFAULT 0',
    'ALTER TABLE products ADD COLUMN IF NOT EXISTS created_at TIMESTAMP DEFAULT NOW()',
    'ALTER TABLE products ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP DEFAULT NOW()'
  ];
  for (const q of alters) await pool.query(q);
}

/* ============================================================
   HELPERS
   ============================================================ */
const IMG_URL_SQL = `CASE WHEN p.image_data IS NOT NULL
  THEN '/api/products/' || p.id || '/image?v=' || FLOOR(EXTRACT(EPOCH FROM COALESCE(p.updated_at, p.created_at)))::bigint
  ELSE p.image_url END`;

const SELECT_FIELDS = `
  p.id, p.name, p.description, p.price, p.old_price,
  p.wholesale_price, p.wholesale_min,
  ${IMG_URL_SQL} AS image_url,
  p.category_id, c.name AS category_name,
  p.is_active, p.featured, p.stock, p.created_at, p.updated_at`;

async function resolveCategory(name) {
  name = String(name || '').trim().slice(0, 100);
  if (!name) return null;
  const found = await pool.query('SELECT id FROM categories WHERE lower(name) = lower($1) LIMIT 1', [name]);
  if (found.rows[0]) return found.rows[0].id;
  const created = await pool.query('INSERT INTO categories (name) VALUES ($1) RETURNING id', [name]);
  return created.rows[0].id;
}

function parseImage(dataUrl) {
  if (!dataUrl) return null;
  const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!m) throw new Error('Formato de imagen no válido (usa JPG, PNG o WebP)');
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > 3 * 1024 * 1024) throw new Error('La imagen es muy grande (máximo 3 MB)');
  return { mime: m[1], buf };
}

function cleanBody(b) {
  const name = String(b.name || '').trim();
  if (!name) return { error: 'El nombre es obligatorio' };
  if (name.length > 200) return { error: 'El nombre es muy largo' };

  const price = Number(b.price);
  if (!isFinite(price) || price <= 0) return { error: 'El precio por unidad debe ser mayor a 0' };

  let old_price = null;
  if (b.old_price !== '' && b.old_price != null) {
    old_price = Number(b.old_price);
    if (!isFinite(old_price) || old_price <= 0) return { error: 'El precio anterior no es válido' };
  }

  let wholesale_price = null, wholesale_min = null;
  if (b.wholesale_price !== '' && b.wholesale_price != null) {
    wholesale_price = Number(b.wholesale_price);
    wholesale_min = parseInt(b.wholesale_min, 10);
    if (!isFinite(wholesale_price) || wholesale_price <= 0) return { error: 'El precio por mayor no es válido' };
    if (wholesale_price >= price) return { error: 'El precio por mayor debe ser menor al precio por unidad' };
    if (!Number.isInteger(wholesale_min) || wholesale_min < 2) return { error: 'La cantidad mínima por mayor debe ser 2 o más' };
  }

  const stock = parseInt(b.stock, 10);
  if (!Number.isInteger(stock) || stock < 0) return { error: 'El stock no es válido' };

  return {
    v: {
      name,
      description: String(b.description || '').trim() || null,
      price, old_price, wholesale_price, wholesale_min, stock,
      featured: !!b.featured,
      is_active: b.is_active !== false
    }
  };
}

/* ============================================================
   AUTENTICACIÓN ADMIN (contraseña en variable ADMIN_PASSWORD)
   ============================================================ */
const sha = s => crypto.createHash('sha256').update(String(s)).digest();
const adminToken = () => crypto.createHmac('sha256', ADMIN_PASSWORD).update('catalogo-admin-v1').digest('hex');

function requireAdmin(req, res, next) {
  if (!ADMIN_PASSWORD) return res.status(503).json({ error: 'Falta configurar ADMIN_PASSWORD en el servidor' });
  const t = String(req.headers['x-admin-token'] || '');
  const ok = t.length === adminToken().length && crypto.timingSafeEqual(Buffer.from(t), Buffer.from(adminToken()));
  if (!ok) return res.status(401).json({ error: 'No autorizado' });
  next();
}

app.post('/api/admin/login', (req, res) => {
  if (!ADMIN_PASSWORD) return res.status(503).json({ error: 'Falta configurar ADMIN_PASSWORD en el servidor' });
  const ok = crypto.timingSafeEqual(sha(req.body && req.body.password), sha(ADMIN_PASSWORD));
  if (!ok) return res.status(401).json({ error: 'Contraseña incorrecta' });
  res.json({ token: adminToken() });
});

/* ============================================================
   API PÚBLICA
   ============================================================ */
app.get('/api/products', async (req, res) => {
  const { search } = req.query;
  const params = [];
  let query = `
    SELECT ${SELECT_FIELDS}
    FROM products p
    LEFT JOIN categories c ON c.id = p.category_id
    WHERE p.is_active = true`;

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

app.get('/api/products/:id/image', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isInteger(id)) return res.status(404).end();
  try {
    const { rows } = await pool.query('SELECT image_data, image_mime FROM products WHERE id = $1', [id]);
    if (!rows[0] || !rows[0].image_data) return res.status(404).end();
    res.set('Content-Type', rows[0].image_mime || 'image/jpeg');
    res.set('Cache-Control', 'public, max-age=31536000, immutable');
    res.send(rows[0].image_data);
  } catch (err) {
    console.error('Error al servir imagen:', err.message);
    res.status(500).end();
  }
});

/* ============================================================
   API ADMIN
   ============================================================ */
app.get('/api/admin/products', requireAdmin, async (req, res) => {
  try {
    const { rows } = await pool.query(`
      SELECT ${SELECT_FIELDS}
      FROM products p
      LEFT JOIN categories c ON c.id = p.category_id
      ORDER BY p.created_at DESC`);
    res.json(rows);
  } catch (err) {
    console.error('Error admin listar:', err.message);
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

app.get('/api/admin/categories', requireAdmin, async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT id, name FROM categories ORDER BY name');
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: 'Error interno del servidor' });
  }
});

app.post('/api/admin/products', requireAdmin, async (req, res) => {
  try {
    const { v, error } = cleanBody(req.body || {});
    if (error) return res.status(400).json({ error });
    const img = parseImage(req.body.image_data);
    const category_id = await resolveCategory(req.body.category_name);

    const { rows } = await pool.query(
      `INSERT INTO products
        (name, description, price, old_price, wholesale_price, wholesale_min, stock,
         featured, is_active, category_id, image_data, image_mime, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12, NOW(), NOW())
       RETURNING id`,
      [v.name, v.description, v.price, v.old_price, v.wholesale_price, v.wholesale_min, v.stock,
       v.featured, v.is_active, category_id, img ? img.buf : null, img ? img.mime : null]
    );
    res.status(201).json({ id: rows[0].id });
  } catch (err) {
    console.error('Error admin crear:', err.message);
    res.status(400).json({ error: err.message || 'No se pudo crear el producto' });
  }
});

app.put('/api/admin/products/:id', requireAdmin, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'ID no válido' });
    const { v, error } = cleanBody(req.body || {});
    if (error) return res.status(400).json({ error });
    const img = parseImage(req.body.image_data);
    const category_id = await resolveCategory(req.body.category_name);

    const vals = [v.name, v.description, v.price, v.old_price, v.wholesale_price, v.wholesale_min,
                  v.stock, v.featured, v.is_active, category_id];
    const sets = ['name=$1', 'description=$2', 'price=$3', 'old_price=$4', 'wholesale_price=$5',
                  'wholesale_min=$6', 'stock=$7', 'featured=$8', 'is_active=$9', 'category_id=$10',
                  'updated_at=NOW()'];
    if (img) {
      vals.push(img.buf); sets.push(`image_data=$${vals.length}`);
      vals.push(img.mime); sets.push(`image_mime=$${vals.length}`);
    } else if (req.body.remove_image) {
      sets.push('image_data=NULL', 'image_mime=NULL', 'image_url=NULL');
    }
    vals.push(id);
    const r = await pool.query(`UPDATE products SET ${sets.join(', ')} WHERE id=$${vals.length}`, vals);
    if (!r.rowCount) return res.status(404).json({ error: 'Producto no encontrado' });
    res.json({ ok: true });
  } catch (err) {
    console.error('Error admin editar:', err.message);
    res.status(400).json({ error: err.message || 'No se pudo guardar el producto' });
  }
});

app.delete('/api/admin/products/:id', requireAdmin, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'ID no válido' });
    await pool.query('DELETE FROM products WHERE id = $1', [id]);
    res.json({ ok: true });
  } catch (err) {
    console.error('Error admin borrar:', err.message);
    res.status(500).json({ error: 'No se pudo eliminar el producto' });
  }
});

// Cualquier otra ruta /api desconocida
app.use('/api', (req, res) => res.status(404).json({ error: 'No encontrado' }));

// Panel de administración
app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));

// Comodín para el frontend
app.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Errores (por ejemplo, imagen demasiado pesada)
app.use((err, req, res, next) => {
  if (err && err.type === 'entity.too.large') return res.status(413).json({ error: 'La imagen es demasiado pesada' });
  console.error(err);
  res.status(500).json({ error: 'Error interno del servidor' });
});

(async () => {
  try {
    await ensureSchema();
    console.log('Esquema de base de datos verificado');
  } catch (err) {
    console.error('No se pudo verificar el esquema:', err.message);
  }
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Servidor escuchando en el puerto ${PORT}`);
    console.log(`Catálogo disponible en http://localhost:${PORT}`);
    if (!ADMIN_PASSWORD) console.warn('ADMIN_PASSWORD no está definida: el panel /admin está desactivado');
  });
})();