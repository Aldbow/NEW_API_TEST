/**
 * Database Service
 * Replaces excel-service.ts and sync-state.ts with MySQL operations
 * All INAPROC data is stored in `inaproc_records` table with JSON data column
 */

import { query, execute, runMigrations } from './db';
import { getUniqueKeyFields, getFilePath } from './drive-config';
import * as XLSX from 'xlsx';

// ============================================================
// INITIALIZATION
// ============================================================

let _migrated = false;

/**
 * Ensure database tables exist (runs once per process)
 */
export async function ensureDatabase(): Promise<void> {
    if (!_migrated) {
        await runMigrations();
        _migrated = true;
    }
}

// ============================================================
// RECORD KEY GENERATION (same logic as excel-service)
// ============================================================

/**
 * Generate a unique key for a record based on endpoint-specific fields
 * Identical logic to the Excel version for consistency
 */
function generateRecordKey(record: any, keyFields: string[]): string {
    return keyFields
        .map(field => {
            // Support "OR" logic for fields (e.g. "kode_rup||kd_rup")
            if (field.includes('||')) {
                const options = field.split('||');
                for (const opt of options) {
                    if (record[opt] !== undefined && record[opt] !== null && String(record[opt]).trim() !== '') {
                        return String(record[opt]);
                    }
                }
                return '';
            }
            return String(record[field] || '');
        })
        .join('|');
}

// ============================================================
// DATA OPERATIONS (replaces excel-service.ts)
// ============================================================

export interface DbOperationResult {
    success: boolean;
    newRecords: number;
    duplicatesSkipped: number;
    totalRecords: number;
    filePath: string; // kept for backward compat with frontend
    error?: string;
}

/**
 * Upsert records into MySQL with deduplication
 * Replaces appendToExcel()
 */
export async function upsertRecords(
    endpoint: string,
    year: string,
    newData: any[]
): Promise<DbOperationResult> {
    const filePath = getFilePath(endpoint, year); // for backward compat display
    const keyFields = getUniqueKeyFields(endpoint);

    try {
        await ensureDatabase();

        let newRecords = 0;
        let duplicatesSkipped = 0;

        console.log(`[DB] Upserting ${newData.length} records for ${endpoint} ${year}`);
        console.log(`[DB] Deduplication keys: [${keyFields.join(', ')}]`);

        // Process in batches of 100 for efficiency
        const BATCH_SIZE = 100;
        for (let i = 0; i < newData.length; i += BATCH_SIZE) {
            const batch = newData.slice(i, i + BATCH_SIZE);

            for (const record of batch) {
                let recordKey = generateRecordKey(record, keyFields);

                // Fallback for empty keys
                if (!recordKey || recordKey === '' || recordKey.split('|').every(k => k === '')) {
                    recordKey = `__hash_${JSON.stringify(record)}`.substring(0, 490);
                }

                // Truncate record_key to fit VARCHAR(500)
                if (recordKey.length > 490) {
                    recordKey = recordKey.substring(0, 490);
                }

                try {
                    const result = await execute(
                        `INSERT INTO inaproc_records (endpoint, year, record_key, data)
                         VALUES (?, ?, ?, ?)
                         ON DUPLICATE KEY UPDATE data = VALUES(data), updated_at = CURRENT_TIMESTAMP`,
                        [endpoint, year, recordKey, JSON.stringify(record)]
                    );

                    if (result.affectedRows === 1) {
                        // New insert
                        newRecords++;
                    } else if (result.affectedRows === 2) {
                        // Updated existing (ON DUPLICATE KEY UPDATE counts as 2)
                        duplicatesSkipped++;
                    }
                } catch (err: any) {
                    console.error(`[DB] Error inserting record:`, err.message);
                    // Continue with next record
                }
            }
        }

        // Get total count
        const countResult = await query<any[]>(
            'SELECT COUNT(*) as cnt FROM inaproc_records WHERE endpoint = ? AND year = ?',
            [endpoint, year]
        );
        const totalRecords = countResult[0]?.cnt || 0;

        console.log(`[DB] Upsert complete: ${newRecords} new, ${duplicatesSkipped} updated, ${totalRecords} total`);

        return {
            success: true,
            newRecords,
            duplicatesSkipped,
            totalRecords,
            filePath,
        };
    } catch (error: any) {
        console.error('[DB] Error in upsertRecords:', error);
        return {
            success: false,
            newRecords: 0,
            duplicatesSkipped: 0,
            totalRecords: 0,
            filePath,
            error: error.message,
        };
    }
}

/**
 * Replace all records for an endpoint/year (used for Legacy full sync)
 * Replaces overwriteExcel()
 */
export async function replaceRecords(
    endpoint: string,
    year: string,
    allData: any[]
): Promise<DbOperationResult> {
    const filePath = getFilePath(endpoint, year);
    const keyFields = getUniqueKeyFields(endpoint);

    try {
        await ensureDatabase();

        console.log(`[DB] Replace strategy: Writing ${allData.length} records for ${endpoint} ${year}`);

        // Delete existing records for this endpoint/year
        await execute(
            'DELETE FROM inaproc_records WHERE endpoint = ? AND year = ?',
            [endpoint, year]
        );

        // Insert all records
        let inserted = 0;
        const BATCH_SIZE = 100;
        for (let i = 0; i < allData.length; i += BATCH_SIZE) {
            const batch = allData.slice(i, i + BATCH_SIZE);

            for (const record of batch) {
                let recordKey = generateRecordKey(record, keyFields);
                if (!recordKey || recordKey === '' || recordKey.split('|').every(k => k === '')) {
                    recordKey = `__hash_${JSON.stringify(record)}`.substring(0, 490);
                }
                if (recordKey.length > 490) {
                    recordKey = recordKey.substring(0, 490);
                }

                try {
                    await execute(
                        `INSERT INTO inaproc_records (endpoint, year, record_key, data)
                         VALUES (?, ?, ?, ?)
                         ON DUPLICATE KEY UPDATE data = VALUES(data), updated_at = CURRENT_TIMESTAMP`,
                        [endpoint, year, recordKey, JSON.stringify(record)]
                    );
                    inserted++;
                } catch (err: any) {
                    console.error(`[DB] Error inserting record in replace:`, err.message);
                }
            }
        }

        console.log(`[DB] Replace complete: ${inserted} records written`);

        return {
            success: true,
            newRecords: inserted,
            duplicatesSkipped: 0,
            totalRecords: inserted,
            filePath,
        };
    } catch (error: any) {
        console.error('[DB] Error in replaceRecords:', error);
        return {
            success: false,
            newRecords: 0,
            duplicatesSkipped: 0,
            totalRecords: 0,
            filePath,
            error: error.message,
        };
    }
}

/**
 * Get record count and info for an endpoint/year
 * Replaces getFileInfo()
 */
export async function getRecordInfo(
    endpoint: string,
    year: string,
    fastMode: boolean = true
): Promise<{
    exists: boolean;
    path: string;
    size: number;
    recordCount: number;
}> {
    const filePath = getFilePath(endpoint, year);

    try {
        await ensureDatabase();

        const countResult = await query<any[]>(
            'SELECT COUNT(*) as cnt FROM inaproc_records WHERE endpoint = ? AND year = ?',
            [endpoint, year]
        );
        const recordCount = countResult[0]?.cnt || 0;

        return {
            exists: recordCount > 0,
            path: filePath,
            size: 0, // Not applicable for DB, kept for compat
            recordCount,
        };
    } catch (error) {
        console.error('[DB] Error in getRecordInfo:', error);
        return {
            exists: false,
            path: filePath,
            size: 0,
            recordCount: 0,
        };
    }
}

/**
 * Get all records for an endpoint/year (for export)
 */
export async function getRecords(
    endpoint: string,
    year: string
): Promise<any[]> {
    try {
        await ensureDatabase();

        const rows = await query<any[]>(
            'SELECT data FROM inaproc_records WHERE endpoint = ? AND year = ? ORDER BY id ASC',
            [endpoint, year]
        );

        return rows.map((row: any) => {
            if (typeof row.data === 'string') {
                return JSON.parse(row.data);
            }
            return row.data;
        });
    } catch (error) {
        console.error('[DB] Error in getRecords:', error);
        return [];
    }
}

/**
 * Delete all records for an endpoint/year
 * Replaces deleteDataFile()
 */
export async function deleteRecords(
    endpoint: string,
    year: string
): Promise<boolean> {
    try {
        await ensureDatabase();
        await execute(
            'DELETE FROM inaproc_records WHERE endpoint = ? AND year = ?',
            [endpoint, year]
        );
        return true;
    } catch (error) {
        console.error('[DB] Error in deleteRecords:', error);
        return false;
    }
}

/**
 * Export records as Excel buffer (for download)
 */
export async function exportToExcelBuffer(
    endpoint: string,
    year: string
): Promise<Buffer | null> {
    try {
        const records = await getRecords(endpoint, year);
        if (records.length === 0) return null;

        const worksheet = XLSX.utils.json_to_sheet(records);
        const workbook = XLSX.utils.book_new();
        XLSX.utils.book_append_sheet(workbook, worksheet, `Data ${year}`);

        return XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
    } catch (error) {
        console.error('[DB] Error in exportToExcelBuffer:', error);
        return null;
    }
}

// ============================================================
// SYNC STATE OPERATIONS (replaces sync-state.ts)
// ============================================================

export interface EndpointSyncState {
    lastCursor: string | null;
    lastSyncDate: string;
    totalRecords: number;
    filePath: string;
}

export interface SyncStateStore {
    [endpoint: string]: {
        [year: string]: EndpointSyncState;
    };
}

export interface ScheduleConfig {
    enabled: boolean;
    type: 'daily' | 'weekly';
    lastRun: string | null;
    endpoints: string[];
}

/**
 * Get sync state for a specific endpoint and year
 */
export async function getSyncState(
    endpoint: string,
    year: string
): Promise<EndpointSyncState | null> {
    try {
        await ensureDatabase();

        const rows = await query<any[]>(
            'SELECT * FROM sync_state WHERE endpoint = ? AND year = ?',
            [endpoint, year]
        );

        if (rows.length === 0) return null;

        const row = rows[0];
        return {
            lastCursor: row.last_cursor || null,
            lastSyncDate: row.last_sync_date ? new Date(row.last_sync_date).toISOString() : new Date().toISOString(),
            totalRecords: row.total_records || 0,
            filePath: row.file_path || getFilePath(endpoint, year),
        };
    } catch (error) {
        console.error('[DB] Error in getSyncState:', error);
        return null;
    }
}

/**
 * Update sync state for a specific endpoint and year
 */
export async function updateSyncState(
    endpoint: string,
    year: string,
    update: Partial<EndpointSyncState>
): Promise<void> {
    try {
        await ensureDatabase();

        const filePath = update.filePath || getFilePath(endpoint, year);

        await execute(
            `INSERT INTO sync_state (endpoint, year, last_cursor, last_sync_date, total_records, file_path)
             VALUES (?, ?, ?, NOW(), ?, ?)
             ON DUPLICATE KEY UPDATE
                last_cursor = VALUES(last_cursor),
                last_sync_date = NOW(),
                total_records = VALUES(total_records),
                file_path = VALUES(file_path)`,
            [
                endpoint,
                year,
                update.lastCursor || null,
                update.totalRecords || 0,
                filePath,
            ]
        );
    } catch (error) {
        console.error('[DB] Error in updateSyncState:', error);
    }
}

/**
 * Get all sync states for display
 */
export async function getAllSyncStates(): Promise<SyncStateStore> {
    try {
        await ensureDatabase();

        const rows = await query<any[]>('SELECT * FROM sync_state ORDER BY endpoint, year');

        const store: SyncStateStore = {};
        for (const row of rows) {
            if (!store[row.endpoint]) {
                store[row.endpoint] = {};
            }
            store[row.endpoint][row.year] = {
                lastCursor: row.last_cursor || null,
                lastSyncDate: row.last_sync_date ? new Date(row.last_sync_date).toISOString() : new Date().toISOString(),
                totalRecords: row.total_records || 0,
                filePath: row.file_path || '',
            };
        }

        return store;
    } catch (error) {
        console.error('[DB] Error in getAllSyncStates:', error);
        return {};
    }
}

/**
 * Reset sync state for a specific endpoint/year
 */
export async function resetSyncState(
    endpoint: string,
    year: string
): Promise<void> {
    try {
        await ensureDatabase();
        await execute(
            'DELETE FROM sync_state WHERE endpoint = ? AND year = ?',
            [endpoint, year]
        );
    } catch (error) {
        console.error('[DB] Error in resetSyncState:', error);
    }
}

// ============================================================
// SCHEDULE OPERATIONS
// ============================================================

/**
 * Get schedule configuration
 */
export async function getScheduleConfig(): Promise<ScheduleConfig> {
    const defaultConfig: ScheduleConfig = {
        enabled: false,
        type: 'daily',
        lastRun: null,
        endpoints: [],
    };

    try {
        await ensureDatabase();

        const rows = await query<any[]>('SELECT * FROM schedule_config WHERE id = 1');

        if (rows.length === 0) return defaultConfig;

        const row = rows[0];
        let endpoints: string[] = [];
        if (row.endpoints) {
            try {
                endpoints = typeof row.endpoints === 'string'
                    ? JSON.parse(row.endpoints)
                    : row.endpoints;
            } catch {
                endpoints = [];
            }
        }

        return {
            enabled: !!row.enabled,
            type: row.type || 'daily',
            lastRun: row.last_run ? new Date(row.last_run).toISOString() : null,
            endpoints,
        };
    } catch (error) {
        console.error('[DB] Error in getScheduleConfig:', error);
        return defaultConfig;
    }
}

/**
 * Update schedule configuration
 */
export async function updateScheduleConfig(
    update: Partial<ScheduleConfig>
): Promise<void> {
    try {
        await ensureDatabase();

        const current = await getScheduleConfig();
        const merged = { ...current, ...update };

        await execute(
            `INSERT INTO schedule_config (id, enabled, type, last_run, endpoints)
             VALUES (1, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
                enabled = VALUES(enabled),
                type = VALUES(type),
                last_run = VALUES(last_run),
                endpoints = VALUES(endpoints)`,
            [
                merged.enabled ? 1 : 0,
                merged.type,
                merged.lastRun ? new Date(merged.lastRun) : null,
                JSON.stringify(merged.endpoints),
            ]
        );
    } catch (error) {
        console.error('[DB] Error in updateScheduleConfig:', error);
    }
}

/**
 * Check if a scheduled sync is due
 */
export async function isScheduledSyncDue(): Promise<boolean> {
    const schedule = await getScheduleConfig();

    if (!schedule.enabled) return false;
    if (!schedule.lastRun) return true; // Never run before

    const lastRun = new Date(schedule.lastRun);
    const now = new Date();
    const diffHours = (now.getTime() - lastRun.getTime()) / (1000 * 60 * 60);

    if (schedule.type === 'daily' && diffHours >= 24) return true;
    if (schedule.type === 'weekly' && diffHours >= 168) return true;

    return false;
}

// ============================================================
// BACKWARD COMPATIBILITY ALIASES
// ============================================================

// These aliases maintain the same function names as the old modules
// so that other parts of the codebase can switch with minimal changes

/** @deprecated Use ensureDatabase() instead */
export const ensureBaseDirectory = ensureDatabase;

/** @deprecated Use ensureDatabase() instead */
export const ensureEndpointFolder = async (_endpoint: string): Promise<string> => {
    await ensureDatabase();
    return 'mysql://database';
};
