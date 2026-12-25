Convierte Paseo en un canal privado de notificaciones push y un punto de entrada de diagnóstico con IA para tus servidores: **sin servicios de push de terceros, sin puertos públicos y sin activaciones automáticas de Agent**.

- **Envía alertas desde cualquier tarea o servicio mediante un único endpoint HTTP privado**: Dirige avisos de trabajos cron, scripts de copia de seguridad, contenedores Docker, pipelines de CI y webhooks internos directamente a tus dispositivos móviles y de escritorio vinculados con una sola petición JSON.
- **Investiga con un Agent desde la alerta**: En las alertas compatibles, elige **Iniciar conversación** debajo del mensaje y confirma para compartir el evento y las instrucciones de investigación configuradas con el Agent. Para continuar en el móvil o el escritorio, selecciona **Abrir conversación** en los detalles.

## Capacidades principales

- **Bandeja de entrada sincronizada en la app**: Accede a **Paseo Notify** desde la barra lateral (con un indicador de no leídas en tiempo real que se vuelve rojo cuando hay alertas `critical` sin leer) o desde el Centro de comandos en escritorio. Filtra por estado de lectura (`No leídas` / `Todas`), origen, gravedad (`critical`, `error`, `warning`, `info`) y búsqueda en título o cuerpo. En pantallas anchas, la lista y los detalles se muestran en paralelo. En el móvil puedes alternar entre ambos. Al cargarse los detalles, la alerta se marca como leída y conserva su posición en la vista actual de No leídas. Si falla la apertura de una notificación del sistema sin conexión o reconectando, la alerta permanece sin leer en la bandeja y se recarga automáticamente al recuperar la conexión. Paseo muestra el cuerpo de la notificación en formato Markdown de forma predeterminada en la vista de detalles.
- **Tres modos de entrega**: Push estándar (título + resumen de 120 caracteres), modo confidencial (`sensitive: true`, vista previa genérica en el push del sistema y sin vista previa del cuerpo en la bandeja; abre los detalles para leer el texto completo) y modo silencioso (`silent: true`, solo en la bandeja de entrada sin despertar tu teléfono).
- **JSON mínimo o mapeo de webhooks sin código**: Envía `{ "title": "...", "body": "..." }` usando valores predeterminados del servidor, o mapea de forma declarativa cargas JSON de webhooks de terceros (como Alertmanager, Grafana o Uptime Kuma) por cada emisor sin escribir código intermedio.
- **Archivos adjuntos en el host**: Adjunta hasta 2 archivos PNG, JPEG o PDF (máximo 4 MiB cada uno), con tipos MIME permitidos por emisor. Los archivos permanecen en tu servidor; los PDF se validan antes de guardarse, aparecen contraídos por defecto y se renderizan página por página bajo demanda en móvil y escritorio sin enviar el archivo PDF original a los clientes.

## Configuración

1. Crea un directorio `paseo-notify/` de acceso exclusivo para el propietario en el directorio raíz de tu daemon de Paseo con `config.json` (`schemaVersion: 2`) y un archivo por emisor en `callers/<callerId>.json`.
2. Almacena únicamente hashes SHA-256 de los tokens de emisor (`pn_<keyId>.<secret>`), junto con políticas por emisor (`allowedSources`, `maxSeverity`, `allowedAttachmentTypes`, `requireSensitive`, `allowSilentCritical`, `conversation`), valores predeterminados y un `defaults.prompt` opcional en el servidor.
3. Envía JSON al endpoint HTTP privado (`127.0.0.1:6766` por defecto, o una IP privada/LAN/Tailscale configurada; se rechazan enlaces públicos o comodín).

Consulta el README del repositorio y `examples/` para configuraciones iniciales, comandos de generación de tokens y detalles de migración desde v0.1.x.

## Gestión de datos y limitaciones

- **Los datos permanecen en tu servidor**: El cuerpo completo de los eventos, las etiquetas, los archivos adjuntos y el estado de SQLite permanecen en el host del daemon (con retención predeterminada de 30 días mediante `retentionDays`). Las notificaciones push estándar solo envían el título y un resumen de 120 caracteres (`sensitive: true` sustituye ambos por una vista previa genérica). El contenido del evento solo se envía a un proveedor de modelos cuando confirmas explícitamente iniciar una conversación con Agent.
- **Transporte privado**: El servidor HTTP ofrece HTTP/1.1 en texto claro únicamente en interfaces privadas. Usa loopback con reenvío SSH o un proxy TLS local, o enlaza una IP privada dentro de una red cifrada de forma independiente como Tailscale.
- **Ámbito de daemon personal**: Diseñado para daemons personales de Paseo (`>= 0.20.3`). Los tokens de emisor aíslan a los clientes HTTP; cualquier dispositivo vinculado al mismo daemon puede consultar las notificaciones de la bandeja de entrada.
