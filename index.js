require('dotenv').config();
const express = require('express');
const cors = require('cors');
const path = require('path');
const crypto = require('crypto');
const pool = require('./src/db');

const app = express();
const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
const ADMIN_USER = process.env.ADMIN_USER || 'admin';

app.use(cors());
app.use(express.json({ limit: '8mb' }));
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));
app.use(express.static(path.join(__dirname, 'public')));

/* ============================================================
   ESQUEMA (Se agrega la tabla settings)
   ============================================================ */
async function ensureSchema() {
  await pool.query(`CREATE TABLE IF NOT EXISTS categories (id SERIAL PRIMARY KEY, name VARCHAR(100) NOT NULL UNIQUE)`);
  await pool.query(`CREATE TABLE IF NOT EXISTS products (
    id SERIAL PRIMARY KEY, name VARCHAR(200) NOT NULL, description TEXT, price NUMERIC(10,2) NOT NULL DEFAULT 0,
    image_url TEXT, category_id INTEGER REFERENCES categories(id) ON DELETE SET NULL, is_active BOOLEAN DEFAULT true, stock INTEGER DEFAULT 0,
    created_at TIMESTAMP DEFAULT NOW(), updated_at TIMESTAMP DEFAULT NOW()
  )`);
  
  // NUEVA TABLA PARA EL LOGO Y NOMBRE
  await pool.query(`CREATE TABLE IF NOT EXISTS settings (
    id INTEGER PRIMARY KEY DEFAULT 1,
    store_name VARCHAR(100) DEFAULT 'Distribuidora',
    logo_data BYTEA,
    logo_mime TEXT,
    updated_at TIMESTAMP DEFAULT NOW()
  )`);
  await pool.query(`INSERT INTO settings (id) VALUES (1) ON CONFLICT DO NOTHING`);

  const alters = [
    'ALTER TABLE products ADD COLUMN IF NOT EXISTS old_price NUMERIC(10,2)',
    'ALTER TABLE products ADD COLUMN IF NOT EXISTS wholesale_price NUMERIC(10,2)',
    'ALTER TABLE products ADD COLUMN IF NOT EXISTS wholesale_min INTEGER',
    'ALTER TABLE products ADD COLUMN IF NOT EXISTS featured BOOLEAN DEFAULT false',
    'ALTER TABLE products ADD COLUMN IF NOT EXISTS image_data BYTEA',
    'ALTER TABLE products ADD COLUMN IF NOT EXISTS image_mime TEXT'
  ];
  for (const q of alters) await pool.query(q);
}

/* ============================================================
   HELPERS
   ============================================================ */
const IMG_URL_SQL = `CASE WHEN p.image_data IS NOT NULL THEN '/api/products/' || p.id || '/image?v=' || FLOOR(EXTRACT(EPOCH FROM COALESCE(p.updated_at, p.created_at)))::bigint ELSE p.image_url END`;
const SELECT_FIELDS = `p.id, p.name, p.description, p.price, p.old_price, p.wholesale_price, p.wholesale_min, ${IMG_URL_SQL} AS image_url, p.category_id, c.name AS category_name, p.is_active, p.featured, p.stock, p.created_at, p.updated_at`;

function parseImage(dataUrl) {
  if (!dataUrl) return null;
  const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!m) throw new Error('Formato de imagen no válido');
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > 3 * 1024 * 1024) throw new Error('La imagen es muy grande (máximo 3 MB)');
  return { mime: m[1], buf };
}

function cleanBody(b) {
  const name = String(b.name || '').trim();
  if (!name) return { error: 'El nombre es obligatorio' };
  const price = Number(b.price);
  if (!isFinite(price) || price <= 0) return { error: 'El precio debe ser mayor a 0' };
  
  let old_price = null;
  if (b.old_price !== '' && b.old_price != null) {
    old_price = Number(b.old_price);
    if (!isFinite(old_price) || old_price <= 0) return { error: 'Precio anterior inválido' };
  }
  
  let wholesale_price = null, wholesale_min = null;
  if (b.wholesale_price !== '' && b.wholesale_price != null) {
    wholesale_price = Number(b.wholesale_price);
    wholesale_min = parseInt(b.wholesale_min, 10);
    if (!isFinite(wholesale_price) || wholesale_price <= 0) return { error: 'Precio por mayor inválido' };
    if (wholesale_price >= price) return { error: 'El precio por mayor debe ser menor al unitario' };
    if (!Number.isInteger(wholesale_min) || wholesale_min < 2) return { error: 'Mínimo de mayoreo debe ser 2+' };
  }
  
  const stock = parseInt(b.stock, 10);
  if (!Number.isInteger(stock) || stock < 0) return { error: 'Stock inválido' };
  
  return { v: { name, description: String(b.description || '').trim() || null, price, old_price, wholesale_price, wholesale_min, stock, featured: !!b.featured, is_active: b.is_active !== false } };
}

/* ============================================================
   AUTENTICACIÓN ADMIN
   ============================================================ */
const sha = s => crypto.createHash('sha256').update(String(s)).digest();
const adminToken = () => crypto.createHmac('sha256', ADMIN_PASSWORD + '|' + ADMIN_USER).update('catalogo-admin-v2').digest('hex');

function requireAdmin(req, res, next) {
  if (!ADMIN_PASSWORD) return res.status(503).json({ error: 'Admin desactivado' });
  const t = String(req.headers['x-admin-token'] || '');
  const ok = t.length === adminToken().length && crypto.timingSafeEqual(Buffer.from(t), Buffer.from(adminToken()));
  if (!ok) return res.status(401).json({ error: 'No autorizado' });
  next();
}

app.post('/api/admin/login', (req, res) => {
  if (!ADMIN_PASSWORD) return res.status(503).json({ error: 'Admin desactivado' });
  const { username, password } = req.body || {};
  const userOk = username && crypto.timingSafeEqual(sha(username.toLowerCase()), sha(ADMIN_USER.toLowerCase()));
  const passOk = password && crypto.timingSafeEqual(sha(password), sha(ADMIN_PASSWORD));
  if (!userOk || !passOk) return res.status(401).json({ error: 'Usuario o contraseña incorrectos' });
  res.json({ token: adminToken() });
});

app.get('/api/admin/verify', requireAdmin, (req, res) => res.json({ ok: true }));
app.post('/api/admin/logout', (req, res) => res.json({ ok: true }));

/* ============================================================
   API PÚBLICA Y SETTINGS
   ============================================================ */
app.get('/api/settings', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT store_name, logo_mime FROM settings WHERE id = 1');
    const r = rows[0] || {};
    res.json({
      store_name: r.store_name || 'Distribuidora',
      logo_url: r.logo_mime ? `/api/settings/logo?v=${Date.now()}` : null
    });
  } catch (err) { res.status(500).json({ error: 'Error interno' }); }
});

app.get('/api/settings/logo', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT logo_data, logo_mime FROM settings WHERE id = 1');
    if (!rows[0] || !rows[0].logo_data) return res.status(404).end();
    res.set('Content-Type', rows[0].logo_mime || 'image/png');
    res.set('Cache-Control', 'public, max-age=31536000, immutable');
    res.send(rows[0].logo_data);
  } catch (err) { res.status(500).end(); }
});

app.get('/api/products', async (req, res) => {
  const { search } = req.query;
  const params = [];
  let query = `SELECT ${SELECT_FIELDS} FROM products p LEFT JOIN categories c ON c.id = p.category_id WHERE p.is_active = true`;
  if (search && search.trim() !== '') {
    params.push(`%${search.trim()}%`);
    query += ` AND (p.name ILIKE $1 OR p.description ILIKE $1)`;
  }
  query += ' ORDER BY p.created_at DESC';
  try {
    const { rows } = await pool.query(query, params);
    res.json(rows);
  } catch (err) { res.status(500).json({ error: 'Error interno' }); }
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
  } catch (err) { res.status(500).end(); }
});

/* ============================================================
   API ADMIN (PRODUCTOS Y CATEGORÍAS)
   ============================================================ */
app.get('/api/admin/products', requireAdmin, async (req, res) => {
  try {
    const { rows } = await pool.query(`SELECT ${SELECT_FIELDS} FROM products p LEFT JOIN categories c ON c.id = p.category_id ORDER BY p.created_at DESC`);
    res.json(rows);
  } catch (err) { res.status(500).json({ error: 'Error interno' }); }
});

app.post('/api/admin/products', requireAdmin, async (req, res) => {
  try {
    const { v, error } = cleanBody(req.body || {});
    if (error) return res.status(400).json({ error });
    const img = parseImage(req.body.image_data);
    let category_id = null;
    if (req.body.category_id) category_id = parseInt(req.body.category_id, 10);

    const { rows } = await pool.query(
      `INSERT INTO products (name, description, price, old_price, wholesale_price, wholesale_min, stock, featured, is_active, category_id, image_data, image_mime, created_at, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12, NOW(), NOW()) RETURNING id`,
      [v.name, v.description, v.price, v.old_price, v.wholesale_price, v.wholesale_min, v.stock, v.featured, v.is_active, category_id, img ? img.buf : null, img ? img.mime : null]
    );
    res.status(201).json({ id: rows[0].id });
  } catch (err) { res.status(400).json({ error: err.message || 'No se pudo crear' }); }
});

app.put('/api/admin/products/:id', requireAdmin, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'ID no válido' });
    const { v, error } = cleanBody(req.body || {});
    if (error) return res.status(400).json({ error });
    const img = parseImage(req.body.image_data);
    
    let category_id = null;
    if (req.body.category_id) category_id = parseInt(req.body.category_id, 10);

    const vals = [v.name, v.description, v.price, v.old_price, v.wholesale_price, v.wholesale_min, v.stock, v.featured, v.is_active, category_id];
    const sets = ['name=$1', 'description=$2', 'price=$3', 'old_price=$4', 'wholesale_price=$5', 'wholesale_min=$6', 'stock=$7', 'featured=$8', 'is_active=$9', 'category_id=$10', 'updated_at=NOW()'];
    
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
  } catch (err) { res.status(400).json({ error: err.message || 'No se pudo guardar' }); }
});

app.delete('/api/admin/products/:id', requireAdmin, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'ID no válido' });
    await pool.query('DELETE FROM products WHERE id = $1', [id]);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: 'No se pudo eliminar' }); }
});

app.get('/api/admin/categories', requireAdmin, async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT id, name FROM categories ORDER BY name');
    res.json(rows);
  } catch (err) { res.status(500).json({ error: 'Error interno' }); }
});

app.post('/api/admin/categories', requireAdmin, async (req, res) => {
  try {
    const name = String(req.body.name || '').trim();
    if (!name) return res.status(400).json({ error: 'El nombre es obligatorio' });
    const { rows } = await pool.query('INSERT INTO categories (name) VALUES ($1) RETURNING id', [name]);
    res.status(201).json({ id: rows[0].id });
  } catch (err) {
    if (err.code === '23505') return res.status(400).json({ error: 'Esa categoría ya existe' });
    res.status(500).json({ error: 'Error al crear la categoría' });
  }
});

app.put('/api/admin/categories/:id', requireAdmin, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    const name = String(req.body.name || '').trim();
    if (!Number.isInteger(id) || !name) return res.status(400).json({ error: 'Datos inválidos' });
    
    const r = await pool.query('UPDATE categories SET name = $1 WHERE id = $2', [name, id]);
    if (!r.rowCount) return res.status(404).json({ error: 'Categoría no encontrada' });
    res.json({ ok: true });
  } catch (err) {
    if (err.code === '23505') return res.status(400).json({ error: 'Esa categoría ya existe' });
    res.status(500).json({ error: 'Error al actualizar la categoría' });
  }
});

app.delete('/api/admin/categories/:id', requireAdmin, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'ID inválido' });
    
    await pool.query('DELETE FROM categories WHERE id = $1', [id]);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: 'Error al eliminar la categoría' }); }
});

/* ============================================================
   API ADMIN (SETTINGS/LOGO)
   ============================================================ */
app.get('/api/admin/settings', requireAdmin, async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT store_name, logo_mime FROM settings WHERE id = 1');
    const r = rows[0] || {};
    res.json({
      store_name: r.store_name || 'Distribuidora',
      logo_url: r.logo_mime ? `/api/settings/logo?v=${Date.now()}` : null
    });
  } catch (err) { res.status(500).json({ error: 'Error interno' }); }
});

app.put('/api/admin/settings', requireAdmin, async (req, res) => {
  try {
    const store_name = String(req.body.store_name || '').trim();
    if (!store_name) return res.status(400).json({ error: 'El nombre es obligatorio' });

    const img = parseImage(req.body.logo_data);

    let sets = ['store_name=$1', 'updated_at=NOW()'];
    let vals = [store_name];

    if (img) {
      vals.push(img.buf); sets.push(`logo_data=$${vals.length}`);
      vals.push(img.mime); sets.push(`logo_mime=$${vals.length}`);
    } else if (req.body.remove_logo) {
      sets.push('logo_data=NULL', 'logo_mime=NULL');
    }

    await pool.query(`UPDATE settings SET ${sets.join(', ')} WHERE id = 1`, vals);
    res.json({ ok: true });
  } catch (err) { res.status(400).json({ error: err.message || 'No se pudo guardar' }); }
});

/* ============================================================
   RUTAS FINALES
   ============================================================ */
app.use('/api', (req, res) => res.status(404).json({ error: 'No encontrado' }));
app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));
app.get('*', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

app.use((err, req, res, next) => {
  if (err && err.type === 'entity.too.large') return res.status(413).json({ error: 'Imagen demasiado pesada' });
  res.status(500).json({ error: 'Error interno' });
});

(async () => {
  try { await ensureSchema(); } catch (err) { console.error('Error DB:', err.message); }
  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Servidor en puerto ${PORT}`);
    if (!ADMIN_PASSWORD) console.warn('ADMIN_PASSWORD no definida');
  });
})();