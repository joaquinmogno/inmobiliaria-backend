import type { Response } from 'express';
import { logger } from './logger.service';
import type { CacheOutcome } from './performance-cache.service';

let active = 0;
const operators = new Map<number, number>();

// One operator can have several tabs or page requests in flight. Keep their
// identity in memory only for the lifetime of those requests, even on abort.
export function observeMonthlyPreparation(res: Response, operator: number) {
    const started = performance.now();
    operators.set(operator, (operators.get(operator) ?? 0) + 1);
    const sample = {
        cache: 'bypass' as CacheOutcome | 'bypass',
        rows: 0, sent: 0, concurrent: ++active, users: operators.size
    };
    res.once('close', () => {
        active--;
        const remaining = (operators.get(operator) ?? 1) - 1;
        if (remaining > 0) operators.set(operator, remaining);
        else operators.delete(operator);
        logger.info('monthly_preparation', {
            ...sample,
            durationMs: Math.round(performance.now() - started),
            rssMiB: Math.round(process.memoryUsage.rss() / 1048576),
            status: res.writableFinished ? res.statusCode : 499
        });
    });
    return sample;
}
