/**
 * MySQL Database Connection Pool
 * Singleton connection pool for MySQL/MariaDB via CPanel
 */

import mysql from 'mysql2/promise';

let pool: mysql.Pool | null = null;

/**
 * Get or create the MySQL connection pool
 */
export function getPool(): mysql.Pool {
    if (!pool) {
        const host = process.env.MYSQL_HOST || 'localhost';
        const port = parseInt(process.env.MYSQL_PORT || '3306', 10);
        const user = process.env.MYSQL_USER || 'root';
        const password = process.env.MYSQL_PASSWORD || '';
        const database = process.env.MYSQL_DATABASE || 'inaproc_data';

        pool = mysql.createPool({
            host,
            port,
            user,
            password,
            database,
            waitForConnections: true,
            connectionLimit: 10,
            maxIdle: 5,
            idleTimeout: 60000,
            queueLimit: 0,
            enableKeepAlive: true,
            keepAliveInitialDelay: 0,
            // Timezone & charset
            timezone: '+07:00',
            charset: 'utf8mb4',
        });

        console.log(`[DB] MySQL pool created → ${user}@${host}:${port}/${database}`);
    }
    return pool;
}

/**
 * Execute a query with the pool
 */
export async function query<T = any>(sql: string, params?: any[]): Promise<T> {
    const db = getPool();
    const [rows] = await db.execute(sql, params);
    return rows as T;
}

/**
 * Execute a query that returns result metadata (INSERT, UPDATE, DELETE)
 */
export async function execute(sql: string, params?: any[]): Promise<mysql.ResultSetHeader> {
    const db = getPool();
    const [result] = await db.execute(sql, params);
    return result as mysql.ResultSetHeader;
}

/**
 * Run database migrations — create tables if they don't exist
 * Called on first connection / app startup
 */
export async function runMigrations(): Promise<void> {
    const db = getPool();

    console.log('[DB] Running migrations...');

    // Table: inaproc_records — stores all fetched data from INAPROC API
    await db.execute(`
        CREATE TABLE IF NOT EXISTS inaproc_records (
            id BIGINT AUTO_INCREMENT PRIMARY KEY,
            endpoint VARCHAR(255) NOT NULL COMMENT 'API endpoint path e.g. /v1/rup/master-satker',
            year VARCHAR(4) NOT NULL COMMENT 'Tahun anggaran',
            record_key VARCHAR(500) NOT NULL COMMENT 'Composite unique key for deduplication',
            data JSON NOT NULL COMMENT 'Full record data as JSON',
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            UNIQUE KEY uk_endpoint_year_key (endpoint, year, record_key),
            INDEX idx_endpoint_year (endpoint, year),
            INDEX idx_created (created_at)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    // Table: sync_state — tracks sync progress per endpoint/year
    await db.execute(`
        CREATE TABLE IF NOT EXISTS sync_state (
            id INT AUTO_INCREMENT PRIMARY KEY,
            endpoint VARCHAR(255) NOT NULL,
            year VARCHAR(4) NOT NULL,
            last_cursor VARCHAR(500) DEFAULT NULL,
            last_sync_date DATETIME DEFAULT CURRENT_TIMESTAMP,
            total_records INT DEFAULT 0,
            file_path VARCHAR(500) DEFAULT NULL COMMENT 'Legacy: path for backward compat display',
            UNIQUE KEY uk_endpoint_year (endpoint, year),
            INDEX idx_sync_date (last_sync_date)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    // Table: schedule_config — automation schedule settings
    await db.execute(`
        CREATE TABLE IF NOT EXISTS schedule_config (
            id INT PRIMARY KEY DEFAULT 1,
            enabled TINYINT(1) DEFAULT 0,
            type VARCHAR(10) DEFAULT 'daily',
            last_run DATETIME DEFAULT NULL,
            endpoints JSON DEFAULT NULL,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    // Insert default schedule config if not exists
    await db.execute(`
        INSERT IGNORE INTO schedule_config (id, enabled, type, endpoints)
        VALUES (1, 0, 'daily', '[]')
    `);

    console.log('[DB] Migrations complete ✓');
}

/**
 * Check database connection health
 */
export async function checkConnection(): Promise<boolean> {
    try {
        const db = getPool();
        await db.execute('SELECT 1');
        return true;
    } catch (error) {
        console.error('[DB] Connection check failed:', error);
        return false;
    }
}

/**
 * Close the pool (for graceful shutdown)
 */
export async function closePool(): Promise<void> {
    if (pool) {
        await pool.end();
        pool = null;
        console.log('[DB] Pool closed');
    }
}
