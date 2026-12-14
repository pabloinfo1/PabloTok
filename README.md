# PabloTok 🎉

Aplicación web multijugador en tiempo real estilo Kahoot para jugar con amigos adivinando a quién (o a quiénes) pertenece cada vídeo, sonido, carpeta de favoritos o ubicación extraída de sus archivos de datos de TikTok (`user_data_tiktok.json`).

## Arquitectura

- **Frontend estático (`/public`)**: HTML5 + CSS3 (Dark Mode responsive para TV y móviles) + JavaScript Vanilla, listo para **GitHub Pages**.
- **Backend en tiempo real (`/worker`)**: **Cloudflare Workers + Durable Objects** con SQLite y WebSocket Hibernation API (100% compatible con el plan gratuito de Cloudflare, sin bases de datos externas).
- **Preprocesador local (`/scripts/build_data.py`)**: Limpia, agrupa y enriquece los JSON de TikTok en un único archivo `public/data/game_data.json`.

---

## 1. Generar `public/data/game_data.json`

1. Pide a cada amigo su archivo `user_data_tiktok.json` (Ajustes de TikTok → Cuenta → Descargar tus datos en formato JSON).
2. Renombra cada archivo con el nombre del amigo (`Pablo.json`, `Sergio.json`, `Adriana.json`, …) y colócalos en la carpeta `raw_jsons/`.
   > Por privacidad, `raw_jsons/*.json` está incluido en `.gitignore` para que los archivos completos de TikTok nunca se suban al repositorio.
3. Ejecuta el preprocesador (Python 3.10+, sin dependencias externas):

```bash
# Procesado rápido local
python scripts/build_data.py

# Recomendado: comprueba vía TikTok oEmbed que cada vídeo sigue siendo público
python scripts/build_data.py --validate

# Opcional: limita el máximo de vídeos individuales por amigo (mantiene todos los compartidos y superfavoritos)
python scripts/build_data.py --validate --max-videos-per-owner 300

# Regenerar dataset de ejemplo/demo
python scripts/build_data.py --generate-sample
```

---

## 2. Desplegar el Backend (Cloudflare Workers — Plan Gratuito)

```bash
cd worker
npm install
npx wrangler login
npx wrangler deploy
```

Wrangler imprimirá la URL de tu Worker (por ejemplo `https://pablotok-worker.<tu-subdominio>.workers.dev`).

> `worker/wrangler.toml` utiliza `new_sqlite_classes = ["GameRoom"]`, compatible con el plan gratuito de Cloudflare Workers.

---

## 3. Conectar y publicar el Frontend (GitHub Pages)

1. Edita `public/js/config.js` y reemplaza `PRODUCTION_WORKER_URL` por la URL de tu Worker desplegado:
   ```js
   const PRODUCTION_WORKER_URL = "https://pablotok-worker.tu-subdominio.workers.dev";
   ```
   *(También puedes cambiarla en caliente desde el botón de estado del servidor en `index.html` o pasando `?worker=https://...` en la URL.)*
2. Publica la carpeta `public/` en **GitHub Pages** (o usando GitHub Actions / rama `gh-pages`).

---

## 4. Desarrollo local

Abre dos terminales desde la raíz del proyecto:

```bash
# Terminal 1: Backend Cloudflare Worker en local (http://127.0.0.1:8787)
cd worker
npm install
npm run dev

# Terminal 2: Servidor estático para /public (http://127.0.0.1:8080)
python -m http.server 8080 --directory public
```

Luego abre `http://127.0.0.1:8080/host.html` en tu pantalla grande y `http://127.0.0.1:8080/play.html` en varias pestañas o móviles.

---

## Reglas de Puntuación

| Resultado | Puntos |
|---|---|
| Acierto exacto de todos los dueños | `1000` + hasta `+500` por velocidad |
| Vídeo compartido: acierto parcial sin fallos | Proporcional a `(acertados / dueños reales)` |
| Marcar a alguien que no era dueño | `0 pts` (evita marcar a todos) |
| **Superfavorito** (Guardado + Me gusta por un mismo amigo) | Multiplicador automático **`×2`** |
