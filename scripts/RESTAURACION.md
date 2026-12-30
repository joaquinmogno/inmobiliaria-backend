# Comprobar una copia externa de PropControl

Usá un equipo descartable y aislado con espacio para la base restaurada y los archivos descomprimidos. Trabajá con un usuario sin privilegios, sin acceso al servidor de producción. El volcado se ejecuta como SQL y el archivo de adjuntos se extrae en el equipo de prueba. Usá únicamente copias de origen confiable.

1. Recuperá del almacenamiento externo el par de archivos cifrados `.sql.enc` y `.tar.gz.enc` de la misma instalación y del mismo corte. Registrá el origen y la fecha de cada uno. Los archivos descargados ya descifrados desde la interfaz tienen otro formato.
2. Instalá Node, GNU tar y las herramientas de PostgreSQL de la versión del servidor de origen. Comprobá que `initdb`, `pg_ctl` y `psql` estén en el PATH.
3. Prepará el backend con `npm ci`, `npx prisma generate` y `npm run build`. Configurá `PGUSER` con el nombre del rol propietario del volcado. Para cargar la configuración compartida, usá `NODE_ENV=test`, una `DATABASE_URL` local de laboratorio y un valor temporal de `SESSION_SECRET`. Proveé la clave original mediante `BACKUP_ENCRYPTION_KEY` a través de un gestor de secretos. Evitá incluirla en comandos, registros y archivos de control de versiones.
4. Desde la raíz del backend, ejecutá lo siguiente.

```sh
npm run verify:restore -- /copias/base.sql.enc /copias/adjuntos.tar.gz.enc
```

El programa inicia su propio clúster temporal, accesible solo por un socket Unix privado. Detiene el servidor y quita los datos temporales al terminar. Si el proceso fue interrumpido, descartá el entorno de prueba.

Una ejecución correcta finaliza con código 0 e informa la cantidad de contratos, liquidaciones, movimientos, rutas únicas verificadas y duración en milisegundos. Compará esas cifras con el registro del corte. Cada ruta de los adjuntos, contratos y logos debe apuntar a un archivo regular no vacío dentro de la copia. La prueba no coteja el contenido de cada archivo con su original ni comprueba que los respaldos se estén enviando al destino externo.

Si falla, conservá los originales cifrados y registrá el fallo sin publicar datos privados. Verificá la clave, la versión de PostgreSQL, el rol del volcado y la correspondencia entre las dos copias. Repetí la prueba antes de dar por recuperable el respaldo.
