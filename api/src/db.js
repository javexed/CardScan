// Database access: Postgres when DATABASE_URL is set (server deployments), otherwise an embedded
// Postgres (PGlite) stored in DATA_DIR, so the desktop app needs no database server.
import pg from 'pg'

export async function openDb({ databaseUrl, dataDir }) {
  if (databaseUrl) return new pg.Pool({ connectionString: databaseUrl })
  const { PGlite } = await import('@electric-sql/pglite')
  const db = new PGlite(dataDir || './data/db', { parsers: { 17: (v) => Buffer.from(v.slice(2), 'hex') } })   // bytea -> Buffer, like pg
  await db.waitReady
  return {
    // pg's simple protocol runs multi-statement scripts when there are no parameters; PGlite needs exec() for that
    async query(sql, params) {
      if (params?.length) return db.query(sql, params)
      const res = await db.exec(sql)
      return res[res.length - 1] ?? { rows: [] }
    },
    end: () => db.close(),
  }
}
