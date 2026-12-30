# Verificación de PropControl

## Antes de publicar

El constructor de Docker instala Poppler para comprobar los recibos y ejecuta `npm test`. Un fallo de compilación o de pruebas impide crear la imagen final. En un checkout independiente se comprueban las rutas y los permisos del backend. Si está disponible el repositorio vecino `../inmobiliaria-frontend`, también se contrasta cada permiso asignable con sus rutas y controles.

GitHub Actions ejecuta la compilación, las pruebas y la integración con PostgreSQL al abrir o actualizar una solicitud de cambios, al actualizar `main` y por ejecución manual. El flujo se define en [checks.yml](../.github/workflows/checks.yml). Una integración que se dispare al recibir un push puede coincidir con un despliegue automático. Para exigir su aprobación antes de desplegar, el proveedor debe esperar el resultado del flujo o recibir únicamente cambios aprobados en una rama protegida.

Para reproducirlo, usá Node 22 con Poppler, curl y un PostgreSQL de prueba. Prepará una base nueva y vacía llamada `propcontrol_integration` en `127.0.0.1:55433`, con un rol local que pueda aplicar las migraciones. Configurá `DATABASE_URL`, `NODE_ENV=test`, `SESSION_SECRET`, `INTEGRATION_ADMIN_EMAIL` e `INTEGRATION_ADMIN_PASSWORD` como en el flujo, con los datos ficticios que utilizan las pruebas.

```sh
npm ci
npx prisma generate
npm test
bash scripts/check-integration.sh
```

El script rechaza otras direcciones y bases que ya tengan tablas públicas. Aplica las migraciones, instala la aplicación y comprueba la disponibilidad de la API en el puerto 3100 antes de ejecutar la integración. Al terminar detiene la API y elimina su directorio temporal. La base queda en el PostgreSQL descartable. Se necesita una instancia limpia para repetir el ciclo.

## Preparación mensual

La API registra un evento JSON `monthly_preparation` al terminar cada consulta de preparación de liquidaciones. Seleccioná un intervalo representativo de registros del backend, con una línea JSON por evento, y procesalo localmente.

```sh
npm run --silent performance:monthly < registros.jsonl
```

| Grupo | Qué mide |
|---|---|
| `miss` | Cálculo inicial de la consulta paginada para esa inmobiliaria y mes |
| `shared` | Una solicitud adicional que espera el cálculo en curso |
| `hit` | Lectura paginada con el resultado en caché |
| `bypass` | Consulta sin paginar, sin usar la caché |

El informe incluye cantidad de respuestas correctas, p50 y p95 en milisegundos, fallos y máximos de filas calculadas y enviadas, solicitudes, operadores simultáneos y memoria residente del proceso en MiB. Excluye de los percentiles los errores y las desconexiones. Si no hay muestras devuelve código 1. La métrica contiene únicamente contadores, estado HTTP y grupo de caché. No incorpora personas, importes ni parámetros de la consulta.

Los tiempos cubren el procesamiento de la ruta y la respuesta del servidor. La latencia desde el teléfono requiere medición aparte. Compará franjas de actividad y volúmenes similares, con suficientes muestras de cada grupo. La memoria es la del proceso al finalizar una petición y la concurrencia se mide al entrar. Si se usan varias réplicas, analizá cada una por separado y comprobá que una modificación se refleje en todas.

La [verificación de respaldos](RESTAURACION.md) se hace por separado con el par de archivos cifrados de un mismo corte.
