const express = require('express');
const { Pool } = require('pg');
const { v4: uuidv4 } = require('uuid');
const EnvelopeEncryption = require('../shared/utils/encryption');

const app = express();
app.use(express.json());

const pool = new Pool({
  user: process.env.DB_USER || 'postgres',
  host: process.env.DB_HOST || 'localhost',
  database: process.env.DB_NAME || 'account_db',
  password: process.env.DB_PASSWORD || 'password',
  port: process.env.DB_PORT || 5432,
});

// Initialize DB
async function initDB() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id UUID PRIMARY KEY,
      encrypted_email TEXT NOT NULL,
      encrypted_email_key TEXT NOT NULL,
      created_at TIMESTAMP DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS wallets (
      id UUID PRIMARY KEY,
      user_id UUID REFERENCES users(id),
      currency VARCHAR(3) NOT NULL,
      created_at TIMESTAMP DEFAULT NOW()
    );
  `);
}

initDB();

// Routes
app.post('/users', async (req, res) => {
  const { email } = req.body;
  const id = uuidv4();
  const encrypted = EnvelopeEncryption.encryptField(email);
  await pool.query(
    'INSERT INTO users (id, encrypted_email, encrypted_email_key) VALUES ($1, $2, $3)',
    [id, encrypted.encryptedData, encrypted.encryptedDataKey]
  );
  res.status(201).json({ id });
});

app.get('/users/:id', async (req, res) => {
  const { id } = req.params;
  const result = await pool.query('SELECT * FROM users WHERE id = $1', [id]);
  if (result.rows.length === 0) return res.status(404).json({ error: 'User not found' });
  const user = result.rows[0];
  const email = EnvelopeEncryption.decryptField(user.encrypted_email, user.encrypted_email_key);
  res.json({ id: user.id, email, created_at: user.created_at });
});

app.post('/wallets', async (req, res) => {
  const { user_id, currency } = req.body;
  const id = uuidv4();
  await pool.query('INSERT INTO wallets (id, user_id, currency) VALUES ($1, $2, $3)', [id, user_id, currency]);
  res.status(201).json({ id });
});

app.get('/wallets/:user_id', async (req, res) => {
  const { user_id } = req.params;
  const result = await pool.query('SELECT * FROM wallets WHERE user_id = $1', [user_id]);
  res.json(result.rows);
});

// Balance is queried from ledger service, but for now, mock
app.get('/wallets/:id/balance', async (req, res) => {
  // In real, call ledger service
  res.json({ balance: 0 }); // Placeholder
});

const PORT = process.env.PORT || 3001;
app.listen(PORT, () => console.log(`Account service listening on port ${PORT}`));