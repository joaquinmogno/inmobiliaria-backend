// Run on a disposable host with trusted PropControl archives and matching PostgreSQL tools.
// PostgreSQL only listens on a private Unix socket inside the temporary directory.
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Client } = require('pg');
const { decryptFileToFile } = require('../dist/services/security.service');

async function verify(databaseBackup, uploadsBackup) {
    if (!databaseBackup || !uploadsBackup) {
        throw new Error('Indicá los archivos .sql.enc y .tar.gz.enc de la misma instalación.');
    }
    const user = process.env.PGUSER || decodeURIComponent(new URL(process.env.DATABASE_URL).username);
    if (!user) throw new Error('Indicá el rol que figura en el volcado a través de PGUSER.');
    const started = performance.now();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-restore-'));
    const cluster = path.join(root, 'cluster');
    const sql = path.join(root, 'restore.sql');
    const tar = path.join(root, 'uploads.tar.gz');
    const files = path.join(root, 'files');
    const port = 5432;
    const run = (file, args) => execFileSync(file, args, {
        cwd: root, stdio: ['ignore', 'ignore', 'pipe'],
        env: { PATH: process.env.PATH, LANG: 'C', PGHOST: root, PGUSER: user, PGPORT: String(port), PGDATABASE: 'postgres' }
    });
    let running = false;
    try {
        fs.mkdirSync(files);
        await decryptFileToFile(databaseBackup, sql);
        await decryptFileToFile(uploadsBackup, tar);
        run('initdb', ['-D', cluster, '-U', user, '--auth-local=trust', '--auth-host=reject', '--no-locale', '-E', 'UTF8']);
        // Avoid passing temporary paths through the shell via pg_ctl -o.
        const socket = root.replaceAll("'", "''").replaceAll('\\', '\\\\');
        fs.appendFileSync(path.join(cluster, 'postgresql.conf'), "\nlisten_addresses = ''\nunix_socket_directories = '" + socket + "'\n");
        run('pg_ctl', ['-D', cluster, '-l', path.join(root, 'postgres.log'), '-w', 'start']);
        running = true;
        run('psql', ['-X', '-v', 'ON_ERROR_STOP=1', '-f', sql]);
        run('tar', ['--no-same-owner', '--no-same-permissions', '--strip-components=1', '-xzf', tar, '-C', files]);
        const client = new Client({ host: root, port, user, database: 'postgres' });
        await client.connect();
        try {
            const { rows: [counts] } = await client.query(`
              SELECT (SELECT COUNT(*)::int FROM "Contrato") AS contratos,
                     (SELECT COUNT(*)::int FROM "Liquidacion") AS liquidaciones,
                     (SELECT COUNT(*)::int FROM "MovimientoCaja") AS movimientos
            `);
            const { rows } = await client.query(`
              SELECT "rutaArchivo" AS archivo FROM "AdjuntoContrato"
              UNION SELECT "rutaArchivo" FROM "AdjuntoPropiedad"
              UNION SELECT "rutaArchivo" FROM "AdjuntoBorradorContrato"
              UNION SELECT "rutaArchivo" FROM "AdjuntoMovimientoCaja"
              UNION SELECT "rutaArchivo" FROM "AdjuntoMovimientoInterno"
              UNION SELECT "rutaArchivoContrato" FROM "Contrato" WHERE "rutaArchivoContrato" IS NOT NULL
              UNION SELECT "logoArchivo" FROM "Inmobiliaria" WHERE "logoArchivo" IS NOT NULL
            `);
            for (const { archivo } of rows) {
                const relative = archivo.replace(/^\/?uploads\//, '');
                const absolute = fs.realpathSync(path.resolve(files, relative));
                const stat = fs.statSync(absolute);
                if (!absolute.startsWith(files + path.sep) || !stat.isFile() || stat.size === 0) {
                    throw new Error('Hay una referencia de archivo inválida en la copia.');
                }
            }
            console.log(JSON.stringify({ ...counts, archivosVerificados: rows.length, duracionMs: Math.round(performance.now() - started) }));
        } finally { await client.end(); }
    } finally {
        if (running) run('pg_ctl', ['-D', cluster, '-m', 'fast', '-w', 'stop']);
        fs.rmSync(root, { recursive: true, force: true });
    }
}

verify(...process.argv.slice(2)).catch(error => {
    console.error('No se pudo verificar la restauración.', error.code || error.message.split('\n')[0]);
    process.exitCode = 1;
});
