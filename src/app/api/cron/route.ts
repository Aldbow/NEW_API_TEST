/**
 * Cron Job API Route
 * Endpoint to be called by CPanel Cron Job for automatic sync
 *
 * Usage in CPanel Cron:
 *   curl -s "https://your-domain.com/api/cron?secret=YOUR_CRON_SECRET"
 *
 * Schedule examples:
 *   Daily at 2 AM:    0 2 * * *
 *   Weekly Sunday:    0 3 * * 0
 *   Every 6 hours:    0 0,6,12,18 * * *
 */

import { NextResponse } from 'next/server';
import {
    getSyncState,
    updateSyncState,
    upsertRecords,
    replaceRecords,
    deleteRecords,
    getRecordInfo,
    updateScheduleConfig,
    getScheduleConfig,
    isScheduledSyncDue,
    ensureDatabase,
} from '@/lib/db-service';
import { getSyncableEndpoints } from '@/lib/constants';
import { getFilePath } from '@/lib/drive-config';

export const dynamic = 'force-dynamic';
export const maxDuration = 300; // 5 minutes max for cron

const BASE_URL = 'https://data.inaproc.id/api';
const JWT_TOKEN = process.env.JWT_TOKEN;
const CRON_SECRET = process.env.CRON_SECRET;

interface CronSyncResult {
    endpoint: string;
    year: string;
    success: boolean;
    newRecords: number;
    totalRecords: number;
    error?: string;
}

export async function GET(request: Request) {
    const { searchParams } = new URL(request.url);
    const secret = searchParams.get('secret');
    const year = searchParams.get('year') || String(new Date().getFullYear());
    const force = searchParams.get('force') === 'true';

    // Security check
    if (!CRON_SECRET || secret !== CRON_SECRET) {
        return NextResponse.json(
            { error: 'Unauthorized. Invalid or missing cron secret.' },
            { status: 401 }
        );
    }

    if (!JWT_TOKEN) {
        return NextResponse.json(
            { error: 'JWT_TOKEN not configured' },
            { status: 500 }
        );
    }

    // Check if sync is due (unless forced)
    if (!force) {
        const isDue = await isScheduledSyncDue();
        if (!isDue) {
            return NextResponse.json({
                message: 'Sync not due yet. Use ?force=true to override.',
                schedule: await getScheduleConfig(),
            });
        }
    }

    await ensureDatabase();

    const syncableEndpoints = getSyncableEndpoints();
    const results: CronSyncResult[] = [];
    let totalNew = 0;
    let totalErrors = 0;

    console.log(`[CRON] Starting auto-sync for ${syncableEndpoints.length} endpoints, year=${year}`);

    for (const ep of syncableEndpoints) {
        try {
            console.log(`[CRON] Syncing: ${ep.label} (${ep.value})`);

            const isLegacy = ep.value.startsWith('/legacy/');
            let isComplete = false;
            let currentCursor: string | null = null;
            const accumulatedData: any[] = [];

            // Get existing cursor for V1 endpoints
            if (!isLegacy) {
                const existingState = await getSyncState(ep.value, year);
                if (existingState?.lastCursor) {
                    currentCursor = existingState.lastCursor;
                }
            }

            // Fetch all pages
            let pagesFetched = 0;
            const maxPages = 200; // High limit for cron

            while (pagesFetched < maxPages) {
                let apiUrl = `${BASE_URL}${ep.value}?limit=100&tahun=${year}&kode_klpd=K34`;
                if (currentCursor) {
                    apiUrl += `&cursor=${encodeURIComponent(currentCursor)}`;
                }

                const res = await fetch(apiUrl, {
                    headers: {
                        'Authorization': `Bearer ${JWT_TOKEN}`,
                        'Accept': 'application/json',
                    },
                });

                if (!res.ok) {
                    throw new Error(`API Error: ${res.status}`);
                }

                const result = await res.json();

                let pageData: any[];
                let hasMoreData = false;
                let nextCursor: string | null = null;

                if (Array.isArray(result)) {
                    pageData = result;
                    hasMoreData = false;
                } else {
                    pageData = result.data || result.rs || [];
                    nextCursor = result.cursor || (result.meta && result.meta.cursor) || null;
                    hasMoreData = !!nextCursor && result.has_more !== false;
                }

                if (pageData.length === 0) break;

                accumulatedData.push(...pageData);
                currentCursor = nextCursor;
                pagesFetched++;

                if (!hasMoreData) {
                    isComplete = true;
                    break;
                }

                // Rate limiting
                await new Promise(r => setTimeout(r, 200));
            }

            // Save to database
            if (accumulatedData.length > 0) {
                let dbResult;

                if (isLegacy && isComplete) {
                    dbResult = await replaceRecords(ep.value, year, accumulatedData);
                } else {
                    dbResult = await upsertRecords(ep.value, year, accumulatedData);
                }

                if (dbResult.success) {
                    await updateSyncState(ep.value, year, {
                        lastCursor: currentCursor,
                        totalRecords: dbResult.totalRecords,
                        filePath: getFilePath(ep.value, year),
                    });

                    totalNew += dbResult.newRecords;
                    results.push({
                        endpoint: ep.value,
                        year,
                        success: true,
                        newRecords: dbResult.newRecords,
                        totalRecords: dbResult.totalRecords,
                    });
                } else {
                    throw new Error(dbResult.error || 'Database write failed');
                }
            } else {
                results.push({
                    endpoint: ep.value,
                    year,
                    success: true,
                    newRecords: 0,
                    totalRecords: 0,
                });
            }

        } catch (error: any) {
            console.error(`[CRON] Error syncing ${ep.value}:`, error.message);
            totalErrors++;
            results.push({
                endpoint: ep.value,
                year,
                success: false,
                newRecords: 0,
                totalRecords: 0,
                error: error.message,
            });
        }

        // Small delay between endpoints
        await new Promise(r => setTimeout(r, 500));
    }

    // Update schedule lastRun
    await updateScheduleConfig({ lastRun: new Date().toISOString() });

    console.log(`[CRON] Sync complete. ${totalNew} new records, ${totalErrors} errors.`);

    return NextResponse.json({
        success: true,
        message: `Cron sync completed for year ${year}`,
        summary: {
            totalEndpoints: syncableEndpoints.length,
            newRecords: totalNew,
            errors: totalErrors,
        },
        results,
        timestamp: new Date().toISOString(),
    });
}
