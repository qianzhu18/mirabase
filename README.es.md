<p align="center"><img src="docs/assets/brand/mirabase-banner-dark.webp" alt="Mirabase" width="600"></p>

<p align="center">
  <a href="https://github.com/mirabase/mirabase/actions/workflows/ci.yml"><img src="https://github.com/mirabase/mirabase/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://github.com/mirabase/mirabase/discussions"><img src="https://img.shields.io/github/discussions/mirabase/mirabase" alt="Discussions"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue.svg" alt="License: Apache-2.0"></a>
  <a href="https://discord.gg/6ABG3vbdn5"><img src="https://img.shields.io/badge/chat-Discord-5865F2.svg" alt="Discord"></a>
</p>

<p align="center"><a href="README.md">English</a> · <a href="README.zh-CN.md">简体中文</a> · <a href="README.es.md">Español</a> · <a href="README.ja.md">日本語</a> · <a href="README.ko.md">한국어</a> · <a href="README.de.md">Deutsch</a> · <a href="README.fr.md">Français</a></p>

**Mirabase es el Agentic Dropbox de código abierto: un único motor autoalojado que da a los agentes de IA un sistema de archivos, una base de conocimiento y memoria a largo plazo**, en lugar de un servicio de memoria, un almacenamiento de archivos y un pipeline de RAG conectados entre sí. Los agentes escriben archivos y conversaciones mediante REST o MCP. Mirabase versiona cada escritura, la indexa para la búsqueda y extrae memorias; cada una cita la versión del archivo y la frase de la que procede, y sigue al archivo cuando cambia ([comparativa](https://mirabase.io/compare)).

Una sola llamada al compilador de contexto devuelve lo que necesita una tarea dentro de un presupuesto de tokens: en una prueba de LoCoMo, un 82 % menos de tokens de entrada que enviar toda la conversación, con el 96 % de la exactitud ([Benchmarks](#benchmarks)). Se ejecuta en tu propia infraestructura y está pensado para agentes que conservan archivos de trabajo y recuerdan decisiones entre sesiones.

| Quieres | Empieza por |
| --- | --- |
| Dar a Claude Code o Codex memoria entre sesiones | [mirabase/skills](https://github.com/mirabase/skills): un plugin de Claude Code, con una sección de `AGENTS.md` para Codex |
| Crear un agente sobre la API | [Inicio rápido](#inicio-rápido) y después [Uso desde código](#uso-desde-código) |
| Ejecutarlo en tu propia infraestructura | [Autoalojamiento](docs/self-hosting.md) |
| Migrar desde Mem0, Zep o Letta | [@mirabase/migrate](integrations/migrate/) (en fase inicial), que importa el JSON que exportaste o guardaste desde ellos |

> [!NOTE]
> Versión preliminar: la 0.11.0 todavía no está publicada, así que el inicio rápido compila el motor desde esta copia local (de 10 a 15 minutos, una sola vez) y la API aún puede cambiar. Consulta [Lo que aún no está disponible](#lo-que-aún-no-está-disponible).

[Inicio rápido](#inicio-rápido) · [Conectar un agente](#conectar-un-agente) · [Cómo funciona](#cómo-funciona) · [Benchmarks](#benchmarks) · [Documentación](docs/README.md) · [Autoalojamiento](docs/self-hosting.md) · [Hoja de ruta](ROADMAP.md)

<img alt="Grabación de terminal: la demo escribe un archivo, lo edita con If-Match, muestra ambas versiones, lista las memorias extraídas de la versión editada y responde una pregunta con una cita a esa versión." src="docs/assets/demo.gif" width="820">

<sub>La demo cambia "Friday" por "Monday" en un archivo; tanto las memorias extraídas como la respuesta citan la versión editada. Grabado con <code>docs/assets/record-demo.sh</code> usando el entorno inicial y su modelo sustituto, al doble de la velocidad normal.</sub>

## Por qué Mirabase

- **Memoria, sistema de archivos y base de conocimiento en un solo motor.** Los agentes guardan archivos de trabajo, conocimiento consultable y memoria a largo plazo en un mismo almacén, detrás de una sola API (REST y MCP), en lugar de unir un servicio de memoria, un almacenamiento de archivos y un pipeline de RAG.
- **Archivos con historial.** Los agentes escriben archivos por ruta; cada cambio crea una versión inmutable que puedes listar, comparar y revertir, junto con ramas, instantáneas y una papelera. Analiza texto, Markdown, PDF, documentos de Office y páginas web, además de imágenes y audio cuando configuras OCR y transcripción.
- **Memorias que citan su fuente.** Las memorias extraídas de archivos y conversaciones citan la versión del archivo y la frase que las respaldan; también puedes escribir memorias directamente. La extracción y las respuestas requieren un endpoint de modelo; el entorno inicial incluye un modelo sustituto.
- **Memoria que sigue las ediciones.** Cuando un archivo cambia, las memorias ligadas a frases sin cambios pasan de inmediato a la nueva versión, mientras que las tareas en segundo plano reemplazan las que provienen de texto modificado. Cuando cambia un hecho ("se mudó a Berlín" después de "vive en París"), la memoria anterior permanece en el historial con `replaced_by`, y las lecturas devuelven primero el valor actual.
- **Un compilador de contexto que reduce el coste en tokens.** Una sola llamada al compilador de contexto, `POST /v2/retrieval/context`, compila pasajes, memorias y archivos para una tarea ajustándolos a tu presupuesto de tokens. En una prueba de LoCoMo, usó un 82 % menos de tokens de entrada que pasar toda la conversación y conservó el 96 % de la exactitud ([Benchmarks](#benchmarks)).
- **Respuestas que se abstienen; olvido que puedes deshacer.** `POST /v2/retrieval/answer` cita versiones de archivos y devuelve `status: "abstained"` cuando nada de lo almacenado respalda una respuesta. Olvidar una memoria la oculta de inmediato, y por defecto puedes restaurarla durante los 30 días siguientes; borrar una es permanente.
- **Abierto, modular y fácil de extender.** Apache-2.0. Los modelos, los embeddings, el reranker, el OCR y la transcripción están detrás de puertos tipados: usa cualquier endpoint compatible con OpenAI u Ollama, o añade un plugin. La búsqueda densa se ejecuta en Qdrant, o dentro de PostgreSQL en despliegues pequeños; los archivos van a un almacenamiento compatible con S3 o a un disco local; y los SDK, la CLI y las integraciones con frameworks están en este repositorio. Consulta [Extender Mirabase](docs/architecture.md#extending-mirabase).

## Inicio rápido

¿Prefieres no alojarlo tú? [Mirabase Cloud](https://mirabase.io/?utm_source=github&utm_medium=readme&utm_campaign=oss) ofrece el mismo motor y la misma API como servicio alojado.

Requisitos previos:

- Git
- Docker Engine 20.10 o superior con Compose 2.24 o superior (Docker Desktop, OrbStack o Colima en macOS; `docker-ce` con `docker-compose-plugin` en Linux), con 6 GiB de memoria y 12 GB de disco libre
- Un shell compatible con Bash (en Windows, usa WSL 2 con integración de Docker Desktop; sin probar)
- `curl`, y `jq` para los comandos de claves en [docs/mcp.md](docs/mcp.md)
- Para ejecutarlo no hace falta una clave de API de modelo ni instalar Node.js en local: el entorno inicial se ejecuta en Docker con un pequeño modelo de embeddings local y un modelo sustituto integrado para las respuestas (los ejemplos de [Uso desde código](#uso-desde-código) necesitan Node.js 24 con pnpm, Python o Go). La lista completa está en [Qué necesitas](docs/self-hosting.md#what-you-need), y `./scripts/self-host.sh doctor --starter` la comprueba

Como todavía no hay una imagen publicada del motor, el primer inicio compila `mirabase-engine:local` desde esta copia local y tarda de 10 a 15 minutos (los inicios posteriores la reutilizan; añade `--build` después de actualizar tu copia local). También descarga una sola vez un pequeño modelo de embeddings (610 MiB), de modo que la búsqueda ordena por significado sin ninguna clave. Tres comandos inician el motor y la base de datos y cargan la URL y la clave de la API en tu shell:

```bash
git clone https://github.com/mirabase/mirabase.git && cd mirabase
docker compose -f compose.quickstart.yml up -d --wait
eval "$(docker compose -f compose.quickstart.yml exec -T engine node dist/starter/main.js env)"
```

A partir de la primera versión publicada, [`scripts/install.sh`](scripts/install.sh) sustituye a la clonación y al arranque con un solo comando, `curl -fsSL https://raw.githubusercontent.com/mirabase/mirabase/main/scripts/install.sh | sh`: descarga la última versión en `./mirabase`, usa la imagen publicada del motor, inicia el entorno inicial e imprime las líneas `eval` y de la demo que hay que ejecutar después. Necesita Docker, `curl` y `tar`, y no usa `sudo`.

Ejecuta la demo para ver una escritura, una edición, el diff, las memorias extraídas y una respuesta citada:

```bash
docker compose -f compose.quickstart.yml exec engine node dist/starter/main.js demo
```

```text
1. Write /demo/launch.md
   version ver_9b70…
2. Edit "on Friday" to "on Monday" with If-Match: "ver_9b70…"
   version ver_b1d0…
3. History of /demo/launch.md: 2 versions in total, newest first: ver_b1d0…, ver_9b70…
   -We ship the Quokka release on Friday.
   +We ship the Quokka release on Monday.
4. Memories extracted from the file (processing runs in the background)
   "Tina owns the launch checklist."
     from /demo/launch.md @ ver_b1d0… (the edited version)
   "We ship the Quokka release on Monday."
     from /demo/launch.md @ ver_b1d0… (the edited version)
5. Answer: When do we ship the Quokka release?
   We ship the Quokka release on Monday. [c1]
   [c1] /demo/launch.md @ ver_b1d0…
```

Fíjate en el paso 4: tras editar el archivo, las memorias extraídas incluyen la frase actualizada y citan la nueva versión (`ver_b1d0…`). En el paso 5, la respuesta cita esa misma versión.

Para probar la API REST directamente, escribe un archivo y búscalo:

```bash
curl -fsS -X PUT "$MIRABASE_API_URL/v2/spaces/default/files?path=/notes/plan.md" \
  -H "Authorization: Bearer $MIRABASE_API_KEY" -H "Content-Type: text/markdown" \
  --data-binary 'We ship on Friday. Tina owns the launch.'

curl -fsS -X POST "$MIRABASE_API_URL/v2/retrieval/search" \
  -H "Authorization: Bearer $MIRABASE_API_KEY" -H "Content-Type: application/json" \
  -d '{"query": "who owns the launch"}'
```

La respuesta de búsqueda devuelve `/notes/plan.md` con el `version_id` de la escritura. Si un comando falla, `docker compose -f compose.quickstart.yml logs engine` muestra el motivo. Si `up` se detiene con `port is already allocated`, otro programa ocupa el puerto 4010: añade `MIRABASE_PORT=4020` a un archivo `.env` junto a `compose.quickstart.yml` y vuelve a ejecutar `up`. Después de cambiar `MIRABASE_PORT`, vuelve a ejecutar la línea `eval`: imprime la dirección con el puerto nuevo.

El modelo sustituto del entorno inicial responde citando la frase que mejor coincide, así que las versiones y las citas provienen del motor mientras que la redacción refleja el modelo sustituto. Para conectar un modelo real, exporta una clave de proveedor (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, …) o inicia Ollama y ejecuta `./scripts/setup-models.sh`: escribe `.env`, reinicia el motor y comprueba cada modelo con una llamada real ([Configuración](docs/configuration.md#models)). Detén el entorno inicial con `docker compose -f compose.quickstart.yml down` (añade `-v` para borrar sus datos y su clave).

El entorno inicial sirve para probar Mirabase, no para datos reales: las contraseñas de la base de datos son fijas y usa HTTP sin cifrar, así que mantenlo en `127.0.0.1`; para datos reales usa el [stack de una sola máquina](docs/self-hosting.md#docker-compose-one-machine). `MIRABASE_API_KEY` del comando `env` es la clave raíz: no inicies agentes de programación desde ese shell y da a cada agente su propia clave ([docs/mcp.md](docs/mcp.md#give-the-agent-its-own-key)).

## Uso desde código

Hasta que se publique la versión 0.11.0, instala los SDK desde esta copia local ([docs/sdks.md](docs/sdks.md)). El cliente lee automáticamente la URL y la clave del entorno inicial que cargó el comando `env` anterior.

**TypeScript**

```ts
import { Mirabase } from "@mirabase/sdk";

const mb = new Mirabase(); // reads MIRABASE_API_URL and MIRABASE_API_KEY

await mb.files.write(
  "/notes/plan.md",
  "# Plan\n\nWe ship on Friday. Tina owns the launch.\n",
  { waitSeconds: 10 },
);
const pack = await mb.context("when do we ship, and who owns it?", {
  budget_tokens: 2000,
  render: "compact",
});
console.log(pack.rendered?.text); // passages and memories, within 2,000 tokens
```

**Python**

```python
from mirabase import Mirabase

mb = Mirabase()  # reads MIRABASE_API_URL and MIRABASE_API_KEY

mb.files.write(
    "/notes/plan.md",
    "# Plan\n\nWe ship on Friday. Tina owns the launch.\n",
    wait_seconds=10,
)
pack = mb.context(
    "when do we ship, and who owns it?",
    budget_tokens=2000,
    render="compact",
)
print(pack["rendered"]["text"])  # passages and memories, within 2,000 tokens
```

## Conectar un agente

El motor expone un endpoint MCP en `$MIRABASE_API_URL/mcp`. Asigna a cada agente su propia clave con alcance limitado a los Spaces y carpetas que necesita ([docs/mcp.md](docs/mcp.md#give-the-agent-its-own-key)). Nunca pongas la clave raíz en un cliente de larga duración; tiene privilegios totales sobre el tenant, incluida la emisión de claves. Con la clave del agente en `AGENT_KEY`, añade el servidor a tu cliente:

**Claude Code**

```bash
claude mcp add --transport http mirabase "$MIRABASE_API_URL/mcp" \
  --header "Authorization: Bearer $AGENT_KEY"
```

**Codex** guarda el nombre de la variable de entorno, no la clave, así que exporta `AGENT_KEY` en el shell donde inicies Codex:

```bash
codex mcp add mirabase --url "$MIRABASE_API_URL/mcp" --bearer-token-env-var AGENT_KEY
```

`/mcp?toolsets=core,memory` lista solo las herramientas core y memory, lo que reduce en aproximadamente un 40 % las definiciones de herramientas que un agente carga en cada conexión ([Pruebas de rendimiento](docs/benchmarks.md#mcp-tool-definition-tokens)). [docs/mcp.md](docs/mcp.md#connect-a-client) recoge los pasos para Cursor, Claude Desktop y otros clientes, lo que cada uno necesita tener instalado, y el plugin de Claude Code que guarda conversaciones (usa el plugin en lugar de la línea `claude mcp add` anterior, no junto con ella). Un motor autoalojado solo acepta claves de API: un conector que únicamente ofrece inicio de sesión con OAuth no puede conectarse a él.

<details><summary>Deja que Claude Code o Codex lo configure por ti</summary>

Abre Claude Code o Codex en un directorio vacío y pega este prompt:

```text
Clona https://github.com/mirabase/mirabase, entra en el nuevo directorio mirabase y lee
AGENTS.md. Configura Mirabase en esta máquina tal como describe su sección
"If you were asked to set Mirabase up for someone": comprueba los requisitos previos,
inicia el stack del entorno inicial con Docker Compose, carga la URL y la clave de la API,
y ejecuta la demo.
Después pregúntame qué cliente MCP uso y si el agente solo puede leer o también escribir.
Siguiendo docs/mcp.md, crea una clave de API dedicada con ese acceso y conecta el cliente
al servidor MCP local con ella; luego comprueba que el cliente lista el servidor. Nunca
pongas la clave raíz en la configuración de un cliente ni imprimas claves completas.
Explica cada paso; si un comando falla, detente y explica por qué.
```

</details>

## Cómo funciona

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/layers-dark.svg">
  <img alt="Las cuatro capas de un Space: un agente escribe archivos y conversaciones; se guardan como archivos versionados, se analizan e indexan en conocimiento y se convierten en memorias que citan una versión de archivo y una frase; el compilador de contexto toma información de las tres capas y devuelve un paquete de contexto citado por tarea dentro de un presupuesto de tokens." src="docs/assets/layers-light.svg" width="680">
</picture>

Un Space contiene cuatro capas sobre los mismos datos, cada una construida sobre la anterior:

1. **Archivos versionados**: rutas, versiones inmutables, ramas y una papelera.
2. **Conocimiento extraído**: cada versión analizada, fragmentada e indexada para búsqueda de texto completo y búsqueda vectorial, incluidas las tablas.
3. **Memoria con procedencia**: hechos de archivos y conversaciones, cada uno citando una versión de archivo y una frase.
4. **Compilador de contexto**: un paquete citado por tarea extraído de las tres capas, reverificado según el acceso del solicitante y ajustado a un presupuesto de tokens.

Un vídeo de 18 segundos por capa (en inglés), y otro sobre lo que ocurre cuando se edita un archivo:

<img alt="Vídeo: tres agentes comparten un Space, cada uno con su propia clave y su propio rol. El agente programador escribe código directamente, la edición del plan que hace el agente investigador espera aprobación, cada cambio llega al flujo de cambios y un archivo vuelve a una versión anterior." src="docs/assets/films/01-file-system.gif" width="820">

<img alt="Vídeo: el mapa de conocimiento opcional agrupa los hechos de un Space por tema, enlaza archivos que nombran a las mismas personas y empresas, marca un duplicado y un contrato sustituido, suma una columna de una tabla sin modelo y devuelve un hecho que cita launch.md en la versión 2." src="docs/assets/films/02-knowledge-base.gif" width="820">

<img alt="Vídeo: las líneas de un chat se convierten en memorias que citan su fuente. Tras una mudanza de Berlín a Lisboa, la memoria de Berlín queda en el historial y las lecturas devuelven Lisboa; pedir que se olvide un número de teléfono lo oculta, con opción de deshacer; una sesión nueva usa las preferencias guardadas." src="docs/assets/films/03-memory.gif" width="820">

<img alt="Vídeo: una tarea tiene más contexto que su presupuesto de 4 000 tokens, y POST /v2/retrieval/context compila dentro de él un paquete de contexto citado. En LoCoMo, con Claude Haiku respondiendo, 5 510 tokens de entrada por pregunta en lugar de 31 299 para toda la conversación, con 82,92 % de exactitud frente a 86,10 %." src="docs/assets/films/04-context-compiler.gif" width="820">

<img alt="Vídeo: launch.md se escribe en la versión 1 y se puede buscar de inmediato; se extraen hechos y memorias, cada uno con una cita de la versión 1. Al cambiar viernes por lunes, la memoria sin cambios pasa a la versión 2 y la del viernes se sustituye, así que la respuesta a la pregunta de cuándo lanzamos es el lunes, con una cita de launch.md en la versión 2." src="docs/assets/films/05-files-to-memory.gif" width="820">

Internamente:

- **Un proceso de motor con roles.** Un único motor en Node.js (`apps/mirabase-engine`) atiende `/v2`, `/mcp` y las tareas en segundo plano. `MIRABASE_ROLE` selecciona `ingest`, `retriever`, `worker`, o los tres si no está definido.
- **PostgreSQL para estado y tareas.** PostgreSQL almacena archivos, versiones, fragmentos, memorias y la cola de tareas, con seguridad a nivel de fila entre tenants y sin un broker de mensajes separado.
- **Originales y vectores.** Los archivos originales se guardan en un almacenamiento de objetos o en un directorio local. Los vectores densos se guardan en un índice vectorial o, en el entorno inicial, en PostgreSQL.
- **Modelos como endpoints HTTP.** Los modelos de embeddings, reranking y chat son endpoints HTTP opcionales.
- **Reverificación antes de devolver resultados.** Los candidatos de búsqueda se vuelven a verificar en PostgreSQL para comprobar el acceso del solicitante y la versión actual antes de devolver resultados.

**Por qué archivos.** Mirabase trata los archivos fuente como la única fuente de verdad y deriva de ellos las versiones, los pasajes de búsqueda y las memorias. Si editas un archivo de políticas de 14 días a 30 días, las memorias cuya frase citada no cambió pasan de inmediato a la nueva versión. Las memorias ligadas al texto modificado se vuelven a destilar y se reemplazan en una sola transacción (o se retiran tras un periodo de gracia predeterminado de 6 horas si no llega ninguna actualización). Eliminar un archivo oculta sus memorias, restaurarlo las recupera y purgarlo las borra salvo que otra fuente siga respaldándolas.

Para ver el ciclo de vida de una memoria desde la escritura hasta el olvido, el flujo de solicitudes, la estructura del repositorio y guías de extensión, consulta [docs/architecture.md](docs/architecture.md) (o [AGENTS.md](AGENTS.md) para agentes de programación).

## Benchmarks

LoCoMo, 1 540 preguntas:

| Sistema | Exactitud |
| --- | --- |
| Mirabase (API v1 anterior, ejecución propia) | 82,21 % |
| MemOS | 80,76 % |
| Mem0 | 64,20 % |

Los tres sistemas se ejecutaron en el mismo marco de evaluación (EverOS) con el mismo modelo de respuesta, gpt-4.1-mini, y fueron evaluados por gpt-4o-mini (para MemOS y Mem0, promediado con otros dos modelos juez). Configuración y salvedades: [docs/benchmarks.md](docs/benchmarks.md).

### Tokens de entrada

En comparación con darle toda la conversación al modelo, Mirabase usa un 82 % menos de tokens de entrada y conserva el 96 % de la exactitud (LoCoMo, Claude Haiku respondiendo).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/token-chart-dark.svg">
  <img alt="Gráfico de barras de tokens de entrada por pregunta en LoCoMo, Claude Haiku respondiendo: toda la conversación en el prompt, 31 299 tokens con 86,10 % de exactitud; contexto de Mirabase (nivel profundo, presupuesto de 4 000 tokens), 5 510 tokens con 82,92 % de exactitud." src="docs/assets/token-chart-light.svg" width="820">
</picture>

| Configuración (LoCoMo, Claude Haiku respondiendo) | Exactitud | Tokens de entrada por pregunta |
| --- | --- | --- |
| Toda la conversación en el prompt | 86,10 % | 31 299 |
| Contexto de Mirabase (nivel profundo, presupuesto de 4 000 tokens) | 82,92 % | 5 510 |

Los tokens de entrada cuentan el prompt completo de respuesta: instrucciones, pregunta y contexto. La comparación de tokens se ejecutó sobre la API `/v2` de este repositorio (2026-12-02); la primera tabla (1 540 preguntas), sobre la API v1 anterior. LoCoMo no tiene una partición de reserva, y el arnés y las salidas por pregunta todavía no están en este repositorio ([configuración y salvedades](docs/benchmarks.md)).

## Despliegue

Las cuatro opciones usan la misma imagen y las mismas migraciones; se diferencian en los controladores y el número de réplicas. En una sola máquina, `./scripts/self-host.sh up` configura y levanta todo el stack de Docker Compose en un comando. Hasta que se publique la versión 0.11.0 no hay una imagen publicada, por lo que Kubernetes y AWS necesitan que la imagen se [compile desde esta copia local](docs/self-hosting.md#build-the-image) y se suba a un registro accesible para ellos.

| | Entorno inicial | Una máquina | Kubernetes | AWS |
|---|---|---|---|---|
| Para | Pruebas y desarrollo; no para datos reales | Un equipo pequeño, una herramienta interna | Una empresa con equipo de plataforma | Un equipo que quiere su propia cuenta en la nube |
| Ejecuta | Motor, base de datos y un pequeño modelo de embeddings; originales en un volumen local; búsqueda dentro de la base de datos | Motor, base de datos, índice vectorial, almacenamiento de objetos, proxy TLS opcional | Réplicas de API y workers; tu base de datos y almacenamiento gestionados | Servicios Fargate, base de datos gestionada, almacenamiento de objetos, balanceador de carga |
| Inicio | [Tres comandos](#inicio-rápido) | [`./scripts/self-host.sh up`](docs/self-hosting.md#docker-compose-one-machine) (o paso a paso: `init`, `docker compose up -d --wait` y luego `docker compose run --rm -T bootstrap`) | [Dos Secrets y luego `helm install`](docs/self-hosting.md#kubernetes) | [Despliega el stack y ejecuta tres tareas únicas](docs/self-hosting.md#aws) |
| Modelos | Un pequeño modelo de embeddings local y un modelo de respuestas de prueba; sin clave | Un pequeño modelo de embeddings local; un modelo de chat que añades con `./scripts/self-host.sh models` | Endpoints que indicas en `config`; hasta entonces, búsqueda por palabras compartidas | Endpoints que indicas como parámetros del stack; hasta entonces, búsqueda por palabras compartidas |
| Límites | Un proceso; búsqueda densa hasta unos 50 000 fragmentos por ámbito de búsqueda, búsqueda solo de texto a partir de ahí | Una máquina; añade procesos worker | La API y los workers escalan por separado | Como Kubernetes con `VectorIndexUrl`; sin él, se aplica el límite de búsqueda densa del entorno inicial (unos 50 000 fragmentos por ámbito) |
| Guía | [Entorno inicial](docs/self-hosting.md#starter) | [Docker Compose](docs/self-hosting.md#docker-compose-one-machine) | [Kubernetes](docs/self-hosting.md#kubernetes) | [AWS](docs/self-hosting.md#aws) |

<details><summary>Soporte de plataformas</summary>

| Plataforma | Entorno inicial y Compose | Estado |
|---|---|---|
| macOS, Apple silicon, Docker Desktop | Sí | Ejecutado por los mantenedores (entorno inicial y Compose) |
| Linux x86-64 | Sí | Ejecutado por el job de inicio rápido en CI en cada cambio |
| Linux arm64 | Sí | La imagen se compila para arm64; sin pruebas de extremo a extremo |
| Windows 11 con WSL 2 y Docker Desktop | Debería funcionar | Sin probar |
| Kubernetes 1.28 o superior | Chart de Helm | Renderizado y validado en CI; la CI lo instala en un clúster kind solo con `values-minimal.yaml` |

</details>

## Mirabase Cloud

Mirabase Cloud ejecuta el mismo motor y la misma API como servicio alojado en [mirabase.io](https://mirabase.io). El motor no envía telemetría de uso, y [docs/editions.md](docs/editions.md) detalla las diferencias entre el autoalojamiento y el servicio alojado. Un despliegue autoalojado no es una versión de prueba: no tiene cuota de almacenamiento ni de escrituras mensuales a menos que la configures.

## Integraciones

| Categoría | Incluido |
|---|---|
| Clientes de agentes | Servidor MCP en `/mcp`; configuraciones y un instalador para Claude Code, Codex, Cursor, Windsurf, VS Code y Claude Desktop ([integrations/mcp](integrations/mcp/)); un plugin de agente con skills y hooks ([mirabase/skills](https://github.com/mirabase/skills)) |
| SDK | TypeScript (`@mirabase/sdk`), Python (`mirabase`), Go y una CLI en Go que monta y sincroniza un Space ([docs/sdks.md](docs/sdks.md#cli)) |
| Frameworks de TypeScript | Vercel AI SDK, LangChain.js, LangGraph.js, OpenAI Agents SDK, Mastra |
| Frameworks de Python | LangChain, LangGraph, LlamaIndex, OpenAI Agents SDK, CrewAI |
| Ejemplos | Chat con tus archivos, revisión de ramas, memoria por usuario, asistente de investigación, memoria para un agente de programación ([ejemplos](examples/README.md)) |

Consulta [docs/sdks.md](docs/sdks.md) para compilar los SDK y la CLI desde esta copia local, e [integrations/README.md](integrations/README.md) para los adaptadores de frameworks.

## Extender Mirabase

Mirabase se puede extender mediante la API HTTP (`/v2`, descrita por `GET /v2/openapi.yaml` y, para agentes, por `GET /llms.txt`), el servidor MCP (`/mcp`, con conjuntos de herramientas y una superficie más pequeña en `/mcp/lean`), skills guardadas en un Space, el plugin de Claude Code ([mirabase/skills](https://github.com/mirabase/skills), configuración en [docs/mcp.md](docs/mcp.md#claude-code)), el flujo de cambios y los webhooks, y plugins de proveedores de modelos ([docs/providers.md](docs/providers.md)). [docs/architecture.md](docs/architecture.md#extending-mirabase) contiene las recetas e indica lo que aún no es extensible.

## Lo que aún no está disponible

Es una versión preliminar: todavía no hay ninguna versión publicada desde este repositorio, no hay interfaz web y la API puede cambiar. La lista completa:

<details><summary>Lo que falta hoy</summary>

- **Todavía no hay ningún lanzamiento desde este repositorio.** `@mirabase/sdk` 0.4.0 en npm y `mirabase` 0.4.0 en PyPI se publicaron antes de abrir este repositorio. El código aquí es más reciente y su primera versión será la 0.11.0. Hasta entonces, compila los SDK desde esta copia local para que coincidan ([docs/sdks.md](docs/sdks.md)); la CLI y el servidor MCP tienen versiones candidatas en npm (`npm install -g @mirabase/cli@next`, `npx @mirabase/mcp@next install`). Tampoco hay una imagen publicada del motor: los archivos de Compose la compilan desde esta copia local.
- **Sin interfaz web.** Los despliegues autoalojados se operan mediante la API, la CLI y los SDK.
- **Sin comando de respaldo para Kubernetes y AWS.** `./scripts/self-host.sh backup`, `restore` y `doctor` cubren el entorno inicial y el stack de una máquina; en Kubernetes y AWS, haz las copias con las instantáneas de tu proveedor ([autoalojamiento](docs/self-hosting.md#backups)).
- **Destinos de despliegue sin probar.** La CI instala el chart de Helm en un clúster kind solo con `values-minimal.yaml`; otros valores, como la configuración por defecto con almacenamiento de objetos e índice vectorial, aún no se han ejecutado en un clúster. Windows no está probado.
- **Los benchmarks publicados son mediciones anteriores.** Los números en [docs/benchmarks.md](docs/benchmarks.md) todavía no cumplen todas las reglas de [docs/measuring.md](docs/measuring.md): las ejecuciones de LoCoMo no tienen una partición de reserva, y el arnés de evaluación y las salidas por pregunta todavía no están en este repositorio. Las nuevas ejecuciones bajo el método los reemplazarán.
- **La API es anterior a la 1.0** y puede cambiar entre versiones menores ([docs/versioning.md](docs/versioning.md)).

</details>

## Hoja de ruta y solicitudes de funciones

Cuéntanos qué construir a continuación. La hoja de ruta pública en [mirabase.io/roadmap](https://mirabase.io/roadmap) muestra lo que está en curso, lo planificado y lo que ha pedido la comunidad; vota allí por las direcciones que quieras. [docs/roadmap.md](docs/roadmap.md) recoge las direcciones ya decididas.

- **Solicitar una función:** abre una [feature request](https://github.com/mirabase/mirabase/issues/new?template=feature_request.yml). Describe primero el problema que intentas resolver y después lo que te gustaría que hiciera Mirabase.
- **¿Todavía es una pregunta abierta?** Inicia una discusión en [Ideas](https://github.com/mirabase/mirabase/discussions/categories/ideas).
- Los cambios en la API pública o en el modelo de datos pasan por el proceso `rfc` de [GOVERNANCE.md](GOVERNANCE.md).

## Contribuir

Los pull requests son bienvenidos. Por ahora, un mantenedor aplica cada pull request aprobado y lo cierra con la etiqueta `landed`, y tú figuras como coautor ([por qué](CONTRIBUTING.md#how-approved-pull-requests-reach-main-for-now)). Lee [CONTRIBUTING.md](CONTRIBUTING.md) para ver [dónde más se necesita ayuda](CONTRIBUTING.md#where-help-is-most-wanted), qué no aceptamos, la configuración, las pruebas que debes ejecutar y cómo se revisan los cambios; [triage.md](docs/community/triage.md) indica en cuánto tiempo suelen recibir respuesta los issues y los pull requests. Si usas Claude Code o Codex, leerá [AGENTS.md](AGENTS.md): dile qué quieres construir y partirá de la estructura, los comandos y las reglas de este repositorio.

## Comunidad

- Preguntas, ideas y proyectos para compartir: [Discussions](https://github.com/mirabase/mirabase/discussions)
- Errores y solicitudes de funciones: [Issues](https://github.com/mirabase/mirabase/issues)
- Reportes de seguridad: [SECURITY.md](SECURITY.md), nunca en un issue público
- Chat con usuarios y mantenedores: [Discord](https://discord.gg/6ABG3vbdn5)
- Tokens de diseño, componentes y guía de estilo de mirabase.io y de la consola: [mirabase/design-system](https://github.com/mirabase/design-system)
- Contribución: [CONTRIBUTING.md](CONTRIBUTING.md) · [Código de conducta](CODE_OF_CONDUCT.md) · [Gobernanza](GOVERNANCE.md)
- Si Mirabase te resulta útil, dale una estrella al repositorio: ayuda a que otras personas lo encuentren

## Licencia

[Apache License 2.0](LICENSE). Consulta también [NOTICE](NOTICE). La licencia no cubre el nombre ni el logotipo de Mirabase: consulta [TRADEMARKS.md](TRADEMARKS.md).
