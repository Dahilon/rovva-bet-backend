import fs from 'node:fs/promises';
import path from 'node:path';
import { Pool } from 'pg';

export async function migratePostgres({ connectionString = process.env.DATABASE_URL || 'postgres://rovva:rovva_dev_password@127.0.0.1:5432/rovva_dev', migrationsDirectory = path.resolve('db/migrations') } = {}) {
  if (!connectionString) throw new Error('DATABASE_URL is required. Start PostgreSQL and copy .env.example before running migrations.');
  const pool = new Pool({ connectionString, max: 2, application_name: 'rovva-bet-migrations' });
  try {
    await pool.query('CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())');
    const files = (await fs.readdir(migrationsDirectory)).filter((file) => file.endsWith('.sql')).sort();
    for (const file of files) {
      const existing = await pool.query('SELECT 1 FROM schema_migrations WHERE version = $1', [file]);
      if (existing.rows[0]) continue;
      const sql = await fs.readFile(path.join(migrationsDirectory, file), 'utf8');
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [file]);
        await client.query('COMMIT');
        console.log(`Applied PostgreSQL migration ${file}`);
      } catch (error) { await client.query('ROLLBACK'); throw error; } finally { client.release(); }
    }
  } finally { await pool.end(); }
}
