# AudioBotWhatsapp 🎵

Bot de WhatsApp pensado para correr en **Termux**, con dos caras:

- **Panel en la terminal** (estilo WhatsApp Web): lista de chats, conversación, enviar mensajes, descargar fotos/videos/audios, responder citando y buscar.
- **Comandos**: mandas un video con `!audio` y te devuelve el **sticker con el audio de ese video**.

El panel está hecho a mano con secuencias ANSI (sin `blessed`, `ink` ni dependencias extra), así que el consumo es mínimo: ideal para Termux.

```
!audio   → sticker + el audio del video
!sticker → sticker normal, sin sonido
!menu    → ayuda
```

Funciona de tres formas:

- `!audio` con un video adjunto (como pie del mensaje).
- Respondiendo (citando) a un video con el comando.
- Con un **link**: `!audio https://www.tiktok.com/@usuario/video/123...` — sirve TikTok, YouTube (incluido Shorts), Instagram, X, Facebook, Twitch, Reddit y todo lo que soporte `yt-dlp`.

---

## Cómo funciona el "sticker con audio"

Desde finales de noviembre de 2026 WhatsApp tiene **sound stickers** (stickers que suenan al tocarlos). No es un WebP con audio dentro: son **dos archivos en un mismo mensaje**.

1. El sticker `.webp` (estático o animado), subido como sticker.
2. Un audio **Ogg/Opus**, subido como audio (igual que una nota de voz, máx. 1 MB).

El vínculo va en el mensaje, con este formato:

```
Message
  audioStickerMessage (134) = FutureProofMessage
    message (1) = Message
      stickerMessage (26) = StickerMessage
        ...url, fileSha256, mediaKey, directPath, mimetype = image/webp
        + audioMessage (26) = AudioMessage
            ...url, directPath, mediaKey, fileSha256, seconds,
               mimetype = "audio/ogg; codecs=opus"
```

Baileys 7 todavía no define los campos 134 y 26, así que `lib/soundSticker.js` **los inyecta al codificar el protobuf**, sin parchear `node_modules`. El resto del mensaje se arma con la API normal de Baileys (subida de media incluida).

---

## Instalación en Termux

```bash
pkg update -y && pkg upgrade -y
pkg install -y nodejs-lts git ffmpeg yt-dlp

# trae el proyecto
git clone https://github.com/Unk1nown/AudioBotWhatsapp.git
cd AudioBotWhatsapp

npm install
npm start
```

La primera vez aparece un **QR en la terminal**: WhatsApp → *Ajustes* → *Dispositivos vinculados* → *Vincular dispositivo*.

La sesión queda guardada en `auth/`, así que las siguientes veces solo corres `npm start`.

### Que no se te muera en segundo plano

```bash
termux-wake-lock          # evita que Android corte la red/proceso
pkg install -y tmux
tmux new -s bot
npm start                 # Ctrl+B, luego D para salir sin cerrar
```

Y desactiva la optimización de batería para Termux en los ajustes de Android.

### Comprobar ffmpeg y yt-dlp

```bash
ffmpeg -hide_banner -encoders | grep -E "libwebp|libopus"
yt-dlp --version
```

Deben aparecer `libwebp` y `libopus` (el paquete `ffmpeg` de Termux los trae) y la versión de `yt-dlp`. Si en tu Termux no hay paquete `yt-dlp`: `python -m pip install -U yt-dlp`.

---

## Panel de terminal

Al arrancar (`npm start`) se abre solo si la salida es una terminal (Termux o PC). Mientras no haya sesión muestra el QR; después entra al panel:

```
 WhatsApp Terminal · 5491111111111
 CHATS · 2                     │ Los pibes · grupo
 Los pibes (3)        14:32    │ 14:30 Ana: hola como andan
   🎬 video (12s)              │ 14:31 Beto: 📷 foto · la costa
 Mamá                 14:20    │ 14:32 Tú: buenisima
   llamame cuando puedas       │
                               │
↩ llamame cuando puedas › hola  │
 Tab escribir · Enter enviar · Ctrl+C salir
```

| Tecla | Qué hace |
| --- | --- |
| `Tab` | Cambia de panel: chats → mensajes → escribir |
| `↑` `↓` | Moverse por los chats o por los mensajes |
| `Enter` | Abrir el chat seleccionado / enviar el mensaje |
| `d` | **Descargar** la foto, el video, el audio o el documento del mensaje seleccionado |
| `r` | Responder citando ese mensaje |
| `/` | Buscar chats (nombre, número o texto de algún mensaje) |
| `Esc` | Cancelar la búsqueda, la respuesta o volver a los chats |
| `Ctrl+C` | Guardar el historial y salir |

Los archivos descargados van a `downloads/` y el historial a `data/history.json` (los dos ignorados por git). El historial se guarda con las claves de descarga, así que puedes bajar una foto de un mensaje viejo incluso después de reiniciar.

En terminales angostas (< 80 columnas) el panel muestra un solo panel a la vez y `Tab` rota entre chats, conversación y entrada.

Si corres el bot sin terminal (por ejemplo con `nohup` o en un servicio), arranca en **modo bot** y solo responde a los comandos, sin panel.

## Comandos de sticker

- Adjunta un video y escribe `!audio` como pie del mensaje, **o** responde a un video con `!audio`.
- El bot reacciona con ⏳ mientras procesa y ✅ al terminar.
- El video se recorta (6 s por defecto) y el sticker se re-comprime por pasos hasta quedar por debajo de ~900 KB, que es el límite de WhatsApp.

### Comandos

| Comando | Qué hace |
| --- | --- |
| `!audio` / `!a` / `!as` / `!sound` / `!sticker-audio` | Sticker + audio del video |
| `!sticker` / `!s` / `!fig` / `!f` | Sticker sin audio |
| `!menu` | Ayuda |

---

## Configuración

| Qué | Dónde |
| --- | --- |
| Prefijo de comandos | `CONFIG.prefix` en `index.js` |
| Duración / calidad del sticker | `LADDER` en `lib/convert.js` |
| Peso máximo del sticker | `MAX_STICKER_BYTES` en `lib/convert.js` |
| Bitrate del audio | `-b:a` en `extractAudio()` (`lib/convert.js`) |
| Ruta de yt-dlp | `YTDLP_PATH=/ruta/yt-dlp npm start` |
| Cookies para links con login | `YTDLP_COOKIES=/ruta/cookies.txt npm start` |
| Descargas | carpeta `downloads/` (ruta en `CONFIG.downloadsDir`, `index.js`) |
| Historial | `data/history.json` |
| Logs | `LOG_LEVEL=info npm start` |

---

## Problemas conocidos

- **El sticker sale sin sonido en el otro teléfono**: los sound stickers están en despliegue gradual; el WhatsApp del que recibe tiene que ser una versión con la función. WhatsApp además los controla por cuenta (`sound_stickers_consumption_enabled` / `sound_stickers_audio_playing_enabled`).
- **El audio y la animación no duran lo mismo en el cliente**: WhatsApp no lo valida, pero algunos clientes repiten el audio en bucle cuando es más largo.
- **El EXIF `sound-sha256` del WebP no se agrega**: WhatsApp Web lo escribe, pero el vínculo real va en el protobuf. Si en el futuro el servidor lo exige, hay que añadirlo.
- **Links que fallan**: Instagram, Facebook y algunos videos privados piden sesión. Exporta tus cookies del navegador (formato Netscape) y arranca con `YTDLP_COOKIES=/ruta/cookies.txt npm start`. YouTube a veces pide un `yt-dlp` reciente: `pkg upgrade yt-dlp`.
- **El video del link se baja a 480p como máximo**: es un sticker de 512 px, no tiene sentido más calidad.
- **El panel no tiene todo WhatsApp**: no hay llamadas, estados, canales ni ajustes. El historial es el que sincroniza Baileys al vincular (los últimos chats) más todo lo que llegue mientras el bot está prendido.
- **El panel necesita terminal**: si lo dejas con `&` o `nohup`, corre sin panel y solo atiende comandos.
- **Formato no oficial y cambiante**: el campo 134 se obtuvo por ingeniería inversa. Una actualización de WhatsApp puede romperlo.
- **Riesgo de ban**: es una librería no oficial (Baileys). Usa un número que no te importe perder.

---

## Estructura

```
index.js             conexión, QR, comandos y flujo de cada mensaje
lib/panel.js         panel TUI (dibujo ANSI, teclas, envío y descargas)
lib/store.js         historial de chats en JSON con guardado diferido
lib/message.js       helpers para leer mensajes (texto, media, tipos)
lib/convert.js       yt-dlp (links) + ffmpeg: video → WebP 512x512, audio → Ogg/Opus
lib/soundSticker.js  protobuf 134/26 + envío del sound sticker
```
