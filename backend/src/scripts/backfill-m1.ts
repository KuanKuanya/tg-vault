import 'dotenv/config';
import pg from 'pg';
import { backfillLegacyBaseline, readBackfillProgress } from '../services/resource/legacyBaselineService.js';

/**
 * M1 存量转基线命令行入口。
 *
 * 用法：
 *   node dist/scripts/backfill-m1.js status
 *   node dist/scripts/backfill-m1.js plan [--limit 500]
 *   node dist/scripts/backfill-m1.js run  [--limit 500] [--no-masters]
 *
 * 约定：
 * - 默认先 plan（dry-run）出清单，再显式 run 落库；
 * - 可重复执行，已转基线的候选只会被跳过，不会产生重复修订或重复映射；
 * - 不修改既有候选的业务字段与审核状态。
 */

const [command = 'status', ...rest] = process.argv.slice(2);
const args = new Set(rest);
const limitArg = rest.find(value => value.startsWith('--limit='));
const limit = limitArg ? Number(limitArg.split('=')[1]) : undefined;
const dryRun = command === 'plan';
const withMasters = !args.has('--no-masters');

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
try {
    if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required');
    if (!['status', 'plan', 'run'].includes(command)) {
        throw new Error('Usage: backfill-m1.js status|plan|run [--limit=N] [--no-masters]');
    }
    if (command === 'status') {
        console.log(JSON.stringify(await readBackfillProgress(pool), null, 2));
    } else {
        const summary = await backfillLegacyBaseline(pool, {
            dryRun,
            limit,
            withMasters,
            actor: 'backfill-m1',
            onProgress: progress => {
                if (progress.processed % 50 === 0 || progress.processed === progress.total) {
                    console.log(`已处理 ${progress.processed}/${progress.total}`);
                }
            },
        });
        console.log(JSON.stringify(summary, null, 2));
        if (summary.errors.length) process.exitCode = 1;
    }
} catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
} finally { await pool.end(); }
