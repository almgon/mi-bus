# Mi Bus — tiempos de espera EMT en el iPhone

Una web app instalable (PWA): eliges las paradas de la EMT que tienes cerca de casa y ves en tiempo real cuántos minutos faltan para cada línea. Se actualiza sola cada 30 s mientras la tienes abierta.

## 1. Consigue acceso a la API (gratis, 5 min)
1. Regístrate en https://mobilitylabs.emtmadrid.es
2. Confirma el email de activación (sin eso la API no funciona).
3. Con ese email y contraseña ya puedes usar la app. Si en tu perfil de desarrollador generas un **X-ClientId** y un **passKey**, mejor usa esos (Ajustes › Tipo de acceso), así no guardas tu contraseña en el móvil.

## 2. Publícala (GitHub Pages, desde Windows)
1. Crea un repositorio en GitHub, por ejemplo `mi-bus`.
2. Sube todos los archivos de esta carpeta (botón "Add file › Upload files"), sin `proxy-worker.js` si no lo vas a usar.
3. En el repo: Settings › Pages › Source: "Deploy from a branch" › rama `main`, carpeta `/ (root)` › Save.
4. En 1 o 2 minutos estará en `https://TU-USUARIO.github.io/mi-bus/`.

(Netlify Drop, arrastrando la carpeta a https://app.netlify.com/drop, también vale.)

## 3. Instálala en el iPhone
Abre la URL en **Safari** › botón Compartir › **Añadir a pantalla de inicio**. Se abre a pantalla completa, como una app normal.

## 4. Úsala
1. **Ajustes**: pon tu acceso y pulsa "Guardar y probar".
2. **Buscar**: "Paradas cerca de mí" (estando en casa) y toca ☆ en las que quieras. También puedes añadirlas por el número que pone en el poste.
3. **Mis paradas**: tiempos por línea y destino, con el siguiente bus debajo. En rojo si llega en menos de 3 min; "+20" si faltan más de 20 min.
4. ✎ en una parada: elige solo las líneas que te interesan y ponle un nombre ("Casa → Metro").

## Si sale "No se pudo conectar con la API"
Lo normal es que la API de la EMT acepte llamadas desde el navegador. Si te bloquea (CORS), usa el proxy:
1. Despliega `proxy-worker.js` en Cloudflare Workers (instrucciones dentro del archivo, plan gratuito).
2. Ajustes › Avanzado › URL base = la URL de tu worker.

## Notas
- Las credenciales y las paradas se guardan solo en tu iPhone (almacenamiento local de Safari). Si borras los datos de Safari, tendrás que volver a ponerlas.
- Solo cubre autobuses **EMT** (azules). Los interurbanos verdes (CRTM) van por otra API distinta.
- Endpoints usados: login `/v1/mobilitylabs/user/login/`, llegadas `/v2/transport/busemtmad/stops/{id}/arrives/`, paradas cercanas `/v2/transport/busemtmad/stops/arroundxy/{lon}/{lat}/{radio}/`, detalle `/v2/transport/busemtmad/stops/{id}/detail/`.
