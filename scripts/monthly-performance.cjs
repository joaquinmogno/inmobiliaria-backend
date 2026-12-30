// Accept structured backend logs on stdin. Keep counts, never log raw requests.
const { createInterface } = require('node:readline');
const sources = ['miss', 'hit', 'shared', 'bypass'];
const groups = new Map(sources.map(source => [source, {
    durations: [], errors: 0, maxConcurrent: 0, maxUsers: 0, maxRssMiB: 0, maxRows: 0, maxSent: 0
}]));
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on('line', line => {
    let record;
    try { record = JSON.parse(line); } catch { return; }
    if (record?.message !== 'monthly_preparation') return;
    const sample = record.meta;
    const group = groups.get(sample?.cache);
    if (!group || ![sample.durationMs, sample.rssMiB, sample.concurrent, sample.users, sample.rows, sample.sent, sample.status]
        .every(value => Number.isFinite(value) && value >= 0)) return;
    if (sample.status < 200 || sample.status >= 300) { group.errors++; return; }
    group.durations.push(sample.durationMs);
    group.maxRssMiB = Math.max(group.maxRssMiB, sample.rssMiB);
    group.maxConcurrent = Math.max(group.maxConcurrent, sample.concurrent);
    group.maxUsers = Math.max(group.maxUsers, sample.users);
    group.maxRows = Math.max(group.maxRows, sample.rows);
    group.maxSent = Math.max(group.maxSent, sample.sent);
});
lines.on('close', () => {
    const report = {};
    for (const [source, { durations, ...counters }] of groups) {
        const count = durations.length;
        if (!count && !counters.errors) continue;
        durations.sort((a, b) => a - b);
        const percentile = p => count ? durations[Math.ceil(p * count) - 1] : null;
        report[source] = { count, p50Ms: percentile(0.5), p95Ms: percentile(0.95), ...counters };
    }
    console.log(JSON.stringify(report, null, 2));
    if (!Object.keys(report).length) {
        console.error('No hay muestras de preparación mensual en el intervalo.');
        process.exitCode = 1;
    }
});
