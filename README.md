# Mi Bus — EMT, Cercanías y Metro en el iPhone

Web app instalable (PWA). Al abrirla ves lo que tienes **cerca de ti**, o el **lugar guardado** donde estés (Casa, Trabajo…). Para cada autobús o tren te dice si **llegas andando** a la parada:

- 🚌 **EMT**: tiempo real (API MobilityLabs).
- 🚆 **Cercanías**: horario oficial de Renfe + retrasos en tiempo real (a través de tu proxy).
- Ⓜ️ **Metro**: **estimado** según el horario oficial del Consorcio ("~cada 5 min"). Metro no publica tiempo real abierto.

🟢 llegas (te sobran 2 min o más) · 🟡 justo · 🔴 no llegas (y te dice cuándo pasa el siguiente que sí coges).

---

## Actualizar desde la versión anterior (repo `mi-bus` ya creado)

### 1. Sube los archivos nuevos
En tu repo: **Add file › Upload files** y arrastra:
`index.html`, `app.js`, `styles.css`, `sw.js`, `.nojekyll`, `README.md` y la carpeta `scripts` → **Commit changes**.

### 2. Crea la tarea automática de horarios
Las carpetas que empiezan por punto a veces no se suben bien arrastrando, así que es mejor crearla a mano:
1. **Add file › Create new file**.
2. En el nombre escribe exactamente: `.github/workflows/datos.yml` (al escribir las `/` se crean las carpetas).
3. Pega el contenido del archivo `.github/workflows/datos.yml` del zip → **Commit changes**.

### 3. Lánzala la primera vez
1. Pestaña **Actions** del repo. Si pide activar los workflows, actívalos.
2. Izquierda: **Actualizar horarios Cercanías y Metro** › botón **Run workflow** › **Run workflow**.
3. Tarda unos 2–4 minutos. Cuando salga ✅, en el repo aparecerá la carpeta `data/` con `stations.json`, `cer/` y `metro/`.
4. A partir de ahí se ejecuta sola cada noche.

> Si falla en el paso "Guardar cambios" con un error de permisos: **Settings › Actions › General › Workflow permissions › Read and write permissions › Save**, y vuelve a lanzarla.

### 4. Despliega el proxy (para retrasos de Cercanías)
1. Crea una cuenta gratis en **dash.cloudflare.com**.
2. **Workers & Pages › Create › Create Worker** › ponle de nombre `mi-bus` › **Deploy**.
3. **Edit code** › borra todo y pega el contenido de `proxy-worker.js`.
4. En la línea `const ALLOWED_ORIGIN = 'https://TU-USUARIO.github.io';` pon tu usuario de GitHub (solo eso, sin `/mi-bus`).
5. **Deploy**. Copia la URL que te da (algo como `https://mi-bus.tu-usuario.workers.dev`).
6. En la app: **Ajustes › Cercanías en tiempo real › URL de tu proxy** → pega la URL → **Guardar y probar**. Debe salir "✅ Retrasos de Cercanías (N trenes)".

Sin proxy la app funciona igual, pero Cercanías sale como "programado" (sin retrasos).

### 5. En el iPhone
Cierra la app del todo y vuelve a abrirla (dos veces si sigue la versión vieja). Safari te pedirá permiso de ubicación: dale **Permitir**.

---

## Uso

- **📍 Aquí**: las paradas y estaciones más cercanas a ti, sin configurar nada.
- **Lugares** (Casa, Trabajo, ＋): toca un lugar ya seleccionado para editarlo. Puedes ponerle **dirección** (buscador) o **"Usar mi ubicación actual"**.
  - Si estás a menos de 300 m del lugar, el tiempo andando se calcula desde donde estás; si no, desde la dirección del lugar (útil para mirar desde el trabajo cómo está lo de casa).
  - Al abrir la app, si estás a menos de 200 m de un lugar guardado, se abre ese directamente (desactivable en Ajustes).
- **Buscar**: elige a qué lugar añadir, y busca paradas cerca, por nº de parada EMT o estaciones de Metro/Cercanías por nombre. ☆ para guardar.
- **✎** en una parada: filtra líneas y ponle nombre.
- **Ajustes › Tu ritmo**: tranquilo / normal / con prisa (cambia el tiempo andando).

## Cómo se calcula

- **Tiempo andando**: distancia en línea recta × 1,3 (las calles no son rectas), a tu ritmo. Es una estimación: si hay que cruzar una vía o una autopista puede quedarse corto.
- **Cercanías**: hora programada + retraso del tren según Renfe. Si el tren no aparece en el feed de retrasos, se muestra como "programado".
- **Metro**: si hay un tren cada 6 min, la espera media es 3 min; se ordena por "andar + espera media". Es orientativo: para el tiempo exacto, la app oficial de Metro.

## Archivos

| Archivo | Para qué |
|---|---|
| `index.html`, `app.js`, `styles.css` | La app |
| `sw.js`, `manifest.webmanifest`, `icons/` | Instalación en el iPhone |
| `scripts/build_data.py` | Descarga y filtra los horarios de Renfe y Metro (lo ejecuta GitHub) |
| `.github/workflows/datos.yml` | Tarea automática diaria |
| `data/` | Horarios generados (no tocar a mano) |
| `proxy-worker.js` | Proxy de Cloudflare: retrasos de Cercanías (y EMT si hiciera falta) |

Fuentes: EMT MobilityLabs · Renfe Data (CC-BY-4.0) · Powered by CRTM (www.crtm.es) · Direcciones: © OpenStreetMap.
