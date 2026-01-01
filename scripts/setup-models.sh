#!/usr/bin/env bash
# Sets up the models of a Mirabase deployment on this machine: finds what you already have, writes the settings, restarts
# the engine and checks each model with a real call. For the starter (compose.quickstart.yml; settings go to `.env`) and
# the one-machine stack (docker-compose.yml; settings go to `.self-host/engine.env`).
#
#   ./scripts/setup-models.sh                 # asks; with no terminal attached it wants --yes or --provider
#   ./scripts/setup-models.sh --yes           # no questions: the first provider found, with its defaults
#   ./scripts/setup-models.sh --check         # change nothing; check what is configured now
#   ./scripts/setup-models.sh --provider openai --llm-model gpt-5-mini --yes
#   ./scripts/setup-models.sh --provider ollama --llm-model qwen3:8b --yes
#   ./scripts/setup-models.sh --provider custom --llm-base-url https://llm.example/v1 --llm-model my-model --llm-api-key-env MY_KEY --yes
#   ./scripts/setup-models.sh --provider none # back to no answer model (the starter: its stand-in model)
#
# What it finds: a provider key in your shell (OPENAI_API_KEY, ANTHROPIC_API_KEY, GEMINI_API_KEY or GOOGLE_API_KEY,
# DASHSCOPE_API_KEY, OPENROUTER_API_KEY, DEEPSEEK_API_KEY, GROQ_API_KEY, MISTRAL_API_KEY) and an Ollama on this machine
# (127.0.0.1:11434, or OLLAMA_HOST). One key is enough: the same model answers, distils memories and writes summaries; where the
# provider can, it also reads text in images and scanned PDFs, and transcribes audio. Embeddings stay on the bundled
# local model unless you pass --embedding.
#
# Options:
#   --stack starter|self-host   which deployment (default: the starter when it runs, else self-host when .self-host/ exists)
#   --provider NAME             openai, anthropic, gemini, dashscope, openrouter, deepseek, groq, mistral, ollama, custom, none
#   --llm-model NAME            instead of the provider's default below (model names change; the check tells you)
#   --llm-base-url URL          for `custom`: an OpenAI-compatible base URL
#   --llm-api-key-env VAR       the variable in your shell that holds the key (never pass a key as an argument)
#   --ocr auto|off              text in images through the provider's vision model (auto: when the provider has one)
#   --transcription auto|off    speech in audio and video (auto: when the provider has a transcription API)
#   --embedding bundled|hash|openai|dashscope   change the embedder; existing content is re-embedded in the background
#   --no-restart                write the settings, do not restart or check
#   --yes                       ask nothing (without a terminal: required, unless --provider says what to write)
#
# Keys are copied from your shell into the settings file (mode 0600) and never printed.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/.." && pwd)
say() { printf '\033[1m[models]\033[0m %s\n' "$*"; }
die() { printf '\033[1;31m[models]\033[0m %s\n' "$*" >&2; exit 1; }

STACK="" PROVIDER="" LLM_MODEL_ARG="" LLM_BASE_ARG="" KEY_ENV_ARG="" OCR=auto ASR=auto EMBEDDING="" RESTART=yes ASSUME_YES=no CHECK_ONLY=no
while [ $# -gt 0 ]; do
  case "$1" in
    --stack) STACK=${2:?}; shift 2 ;;
    --provider) PROVIDER=${2:?}; shift 2 ;;
    --llm-model) LLM_MODEL_ARG=${2:?}; shift 2 ;;
    --llm-base-url) LLM_BASE_ARG=${2:?}; shift 2 ;;
    --llm-api-key-env) KEY_ENV_ARG=${2:?}; shift 2 ;;
    --ocr) OCR=${2:?}; shift 2 ;;
    --transcription) ASR=${2:?}; shift 2 ;;
    --embedding) EMBEDDING=${2:?}; shift 2 ;;
    --no-restart) RESTART=no; shift ;;
    --yes|-y) ASSUME_YES=yes; shift ;;
    --check) CHECK_ONLY=yes; shift ;;
    -h|--help) sed -n '2,32p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die "unknown option $1 (see --help)" ;;
  esac
done
if [ ! -t 0 ] && [ "$ASSUME_YES" = no ] && [ "$CHECK_ONLY" = no ]; then
  # Nobody to ask. Writing a key that happens to be in the environment and restarting the engine needs a decision.
  [ -n "$PROVIDER" ] || die "no terminal to ask on: pass --yes (takes the first provider found) or --provider NAME (see --help). Nothing was changed"
  ASSUME_YES=yes
fi

if [ -z "$STACK" ]; then
  # A checkout can hold both: the one whose engine runs wins, then the one-machine stack if it was ever initialised.
  if [ -n "$(cd "$ROOT" && docker compose -f compose.quickstart.yml ps -q engine 2>/dev/null)" ]; then STACK=starter
  elif [ -f "$ROOT/.self-host/engine.env" ]; then STACK=self-host
  else STACK=starter; fi
fi
case "$STACK" in
  starter) FILE="$ROOT/.env"; FILE_NAME=".env"; COMPOSE=(docker compose -f compose.quickstart.yml) ;;
  self-host)
    FILE="$ROOT/.self-host/engine.env"; FILE_NAME=".self-host/engine.env"; COMPOSE=(docker compose)
    [ -f "$FILE" ] || die "no .self-host/engine.env yet; run './scripts/self-host.sh up' first"
    ;;
  *) die "--stack must be starter or self-host" ;;
esac
compose() { (cd "$ROOT" && "${COMPOSE[@]}" "$@"); }

check() {
  [ -n "$(compose ps -q engine 2>/dev/null)" ] || die "the engine is not running; start the stack first"
  say "checking from the engine (one embedding call, one short chat call)"
  local rc=0
  compose exec -T engine node dist/ops/models-check-cli.js || rc=$?
  if [ "$rc" -ne 0 ]; then
    echo
    say "a model failed its check. The reason is on its line: a wrong model name or key shows as the provider's status \
(401, 404). Run this again with --llm-model or after fixing the key; '${COMPOSE[*]} logs engine' has the details"
  fi
  return "$rc"
}
if [ "$CHECK_ONLY" = yes ]; then check; exit $?; fi

# ---- providers --------------------------------------------------------------------------------------------------------
#
# provider_row <name> prints: key variable | base URL | protocol | default model | OCR base URL (- for none, = for the
# LLM endpoint itself) | transcription base URL (- for none) | transcription model.
# The model names are the small, inexpensive general models at the time of writing; --llm-model overrides them.
provider_row() {
  case "$1" in
    openai)     echo "OPENAI_API_KEY|https://api.openai.com/v1|openai|gpt-5-mini|=|https://api.openai.com/v1|whisper-1" ;;
    anthropic)  echo "ANTHROPIC_API_KEY|https://api.anthropic.com|anthropic|claude-haiku-4-5|https://api.anthropic.com/v1|-|-" ;;
    gemini)     echo "GEMINI_API_KEY|https://generativelanguage.googleapis.com|gemini|gemini-2.5-flash|https://generativelanguage.googleapis.com/v1beta/openai|-|-" ;;
    dashscope)  echo "DASHSCOPE_API_KEY|https://dashscope-intl.aliyuncs.com/compatible-mode/v1|openai|qwen-plus|dashscope|dashscope|-" ;;
    openrouter) echo "OPENROUTER_API_KEY|https://openrouter.ai/api/v1|openai|openai/gpt-5-mini|=|-|-" ;;
    deepseek)   echo "DEEPSEEK_API_KEY|https://api.deepseek.com/v1|openai|deepseek-chat|-|-|-" ;;
    groq)       echo "GROQ_API_KEY|https://api.groq.com/openai/v1|openai|llama-3.3-70b-versatile|-|https://api.groq.com/openai/v1|whisper-large-v3-turbo" ;;
    mistral)    echo "MISTRAL_API_KEY|https://api.mistral.ai/v1|openai|mistral-small-latest|=|-|-" ;;
    *) return 1 ;;
  esac
}
PROVIDERS="openai anthropic gemini dashscope openrouter deepseek groq mistral"

key_env_of() {
  # The variable that holds this provider's key in the caller's shell, if any is set.
  local name
  name=$(provider_row "$1" | cut -d'|' -f1)
  if [ "$1" = gemini ] && [ -z "${GEMINI_API_KEY:-}" ] && [ -n "${GOOGLE_API_KEY:-}" ]; then name=GOOGLE_API_KEY; fi
  [ -n "${!name:-}" ] && echo "$name"
}

# Ollama listens on 127.0.0.1 unless OLLAMA_HOST says otherwise; on Linux the containers reach it only on another
# address (docs/self-hosting.md, "Model servers on this machine"), so that one is asked too.
OLLAMA_MODELS="" OLLAMA_AT=""
ollama_addresses() {
  echo "127.0.0.1:11434"
  local host=${OLLAMA_HOST:-}
  host=${host#http://}; host=${host%/}
  case "$host" in ""|0.0.0.0*|127.0.0.1*|localhost*|*//*) ;; *:*) echo "$host" ;; *) echo "$host:11434" ;; esac
}
if command -v curl >/dev/null 2>&1; then
  for address in $(ollama_addresses); do
    # Embedding models cannot answer; they are left out of the list.
    OLLAMA_MODELS=$(curl -s --max-time 2 "http://$address/api/tags" 2>/dev/null \
      | tr ',' '\n' | sed -n 's/.*"name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | grep -vi 'embed' || true)
    if [ -n "$OLLAMA_MODELS" ]; then OLLAMA_AT=$address; break; fi
  done
fi

FOUND=()
for name in $PROVIDERS; do
  if key_env_of "$name" >/dev/null; then FOUND+=("$name"); fi
done
[ -z "$OLLAMA_MODELS" ] || FOUND+=("ollama")

if [ -z "$PROVIDER" ]; then
  echo "Models for the $STACK deployment (settings file: $FILE_NAME)"
  echo
  if [ ${#FOUND[@]} -eq 0 ]; then
    cat <<OUT
No provider key in this shell and no Ollama on 127.0.0.1:11434 (or at OLLAMA_HOST). Either
  export OPENAI_API_KEY=…      (or ANTHROPIC_API_KEY, GEMINI_API_KEY, DASHSCOPE_API_KEY, OPENROUTER_API_KEY,
                                DEEPSEEK_API_KEY, GROQ_API_KEY, MISTRAL_API_KEY) and run this again,
  or install Ollama (https://ollama.com), 'ollama pull qwen3:8b', and run this again,
  or name any OpenAI-compatible endpoint: --provider custom --llm-base-url URL --llm-model NAME --llm-api-key-env VAR

Nothing was changed. Current state:
OUT
    check || true
    exit 1
  fi
  echo "Found:"
  i=1
  for name in "${FOUND[@]}"; do
    if [ "$name" = ollama ]; then echo "  $i) ollama on this machine: $(echo "$OLLAMA_MODELS" | tr '\n' ' ')"
    else echo "  $i) $name ($(key_env_of "$name") is set; default model $(provider_row "$name" | cut -d'|' -f4))"; fi
    i=$((i + 1))
  done
  PROVIDER=${FOUND[0]}
  if [ "$ASSUME_YES" = no ] && [ ${#FOUND[@]} -gt 1 ]; then
    printf 'Which one answers, distils memories and writes summaries? [1] '
    read -r choice
    choice=${choice:-1}
    case "$choice" in ''|*[!0-9]*) die "not a number: $choice" ;; esac
    [ "$choice" -ge 1 ] && [ "$choice" -le ${#FOUND[@]} ] || die "no such choice: $choice"
    PROVIDER=${FOUND[$((choice - 1))]}
  fi
  echo
fi

# ---- what to write ----------------------------------------------------------------------------------------------------

LLM_BASE="" LLM_PROTOCOL=openai LLM_MODEL="" KEY_ENV="" OCR_BASE="-" ASR_BASE="-" ASR_MODEL="-"
case "$PROVIDER" in
  none) ;;
  ollama)
    [ -n "$OLLAMA_MODELS" ] || die "no Ollama answers on 127.0.0.1:11434 or at OLLAMA_HOST (or it has no chat model: 'ollama pull qwen3:8b')"
    LLM_BASE="http://host.docker.internal:${OLLAMA_AT##*:}/v1"
    LLM_MODEL=${LLM_MODEL_ARG:-$(echo "$OLLAMA_MODELS" | head -n 1)}
    if [ -z "$LLM_MODEL_ARG" ] && [ "$ASSUME_YES" = no ] && [ "$(echo "$OLLAMA_MODELS" | wc -l)" -gt 1 ]; then
      printf 'Which Ollama model? [%s] ' "$LLM_MODEL"
      read -r choice
      LLM_MODEL=${choice:-$LLM_MODEL}
    fi
    echo "$OLLAMA_MODELS" | grep -Fqx "$LLM_MODEL" || die "Ollama has no model named $LLM_MODEL (it has: $(echo "$OLLAMA_MODELS" | tr '\n' ' '))"
    # This shell reached Ollama at $OLLAMA_AT; the engine runs in a container and reaches this machine by another
    # address. On Linux, Ollama's default (127.0.0.1 only) refuses it, so ask from the engine before writing anything.
    if [ -n "$(compose ps -q engine 2>/dev/null)" ] && ! compose exec -T engine node -e \
      "fetch('$LLM_BASE'.replace(/v1\$/, 'api/tags'), { signal: AbortSignal.timeout(4000) }).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))" >/dev/null 2>&1; then
      die "Ollama answers this shell at $OLLAMA_AT, but the engine's container cannot reach it at ${LLM_BASE%/v1}. \
On Linux, Ollama listens on 127.0.0.1 only: make it listen on Docker's bridge address as well \
(docker network inspect bridge -f '{{(index .IPAM.Config 0).Gateway}}' prints it, usually 172.17.0.1) by setting \
OLLAMA_HOST=<that address> for the Ollama service, restart Ollama, and run this again with OLLAMA_HOST set the same \
way. Do not use 0.0.0.0 without a firewall: it opens Ollama to your network. Nothing was changed \
(docs/self-hosting.md, \"Model servers on this machine\")"
    fi
    ;;
  custom)
    [ -n "$LLM_BASE_ARG" ] && [ -n "$LLM_MODEL_ARG" ] || die "--provider custom needs --llm-base-url and --llm-model (and --llm-api-key-env when the endpoint wants a key)"
    LLM_BASE=$LLM_BASE_ARG; LLM_MODEL=$LLM_MODEL_ARG; KEY_ENV=$KEY_ENV_ARG
    ;;
  *)
    row=$(provider_row "$PROVIDER") || die "unknown provider $PROVIDER (one of: $PROVIDERS ollama custom none)"
    IFS='|' read -r _ LLM_BASE LLM_PROTOCOL LLM_MODEL OCR_BASE ASR_BASE ASR_MODEL <<<"$row"
    LLM_BASE=${LLM_BASE_ARG:-$LLM_BASE}
    LLM_MODEL=${LLM_MODEL_ARG:-$LLM_MODEL}
    KEY_ENV=${KEY_ENV_ARG:-$(key_env_of "$PROVIDER" || true)}
    [ -n "$KEY_ENV" ] || die "no key for $PROVIDER in this shell: export $(provider_row "$PROVIDER" | cut -d'|' -f1)=… first (or name the variable with --llm-api-key-env)"
    ;;
esac
KEY=""
if [ -n "$KEY_ENV" ]; then
  KEY=${!KEY_ENV:-}
  [ -n "$KEY" ] || die "the variable $KEY_ENV is empty in this shell"
fi
[ "$OCR" = auto ] || OCR_BASE="-"
[ "$ASR" = auto ] || ASR_BASE="-"

MANAGED="LLM_BASE_URL LLM_MODEL LLM_API_KEY LLM_PROTOCOL MIRABASE_OCR_CMD MIRABASE_OCR_BASE_URL MIRABASE_OCR_MODEL \
MIRABASE_OCR_API_KEY MIRABASE_WHISPER_CMD MIRABASE_ASR_BASE_URL MIRABASE_ASR_MODEL MIRABASE_ASR_API_KEY"
# Not named LINES: with a terminal attached bash sets that variable to the window's height after each command.
SETTINGS=()
add() {
  # add <name> <value>: one line of the settings file, read by Compose. A plain value is written as it is. Anything
  # else is quoted: unquoted, Compose would substitute `$NAME` and cut the value at ` #`.
  local value=$2
  case "$value" in
    *$'\n'*) die "the value of $1 has a line break and cannot be written to an env file" ;;
    *[!A-Za-z0-9_./:@%+=,{}\ -]*)
      case "$value" in
        *\'*)
          value=${value//\\/\\\\}; value=${value//\"/\\\"}; value=${value//\$/\\\$}
          SETTINGS+=("$1=\"$value\"") ;;
        *) SETTINGS+=("$1='$value'") ;;
      esac ;;
    *) SETTINGS+=("$1=$value") ;;
  esac
}
OCR_NOTE="off (images and scanned PDFs are stored; their text is not extracted)"
ASR_NOTE="off (audio and video are stored; their speech is not transcribed)"
if [ "$PROVIDER" != none ]; then
  add LLM_BASE_URL "$LLM_BASE"
  add LLM_MODEL "$LLM_MODEL"
  add LLM_API_KEY "${KEY:-local}"
  [ "$LLM_PROTOCOL" = openai ] || add LLM_PROTOCOL "$LLM_PROTOCOL"
  case "$OCR_BASE" in
    -) ;;
    dashscope)
      add MIRABASE_OCR_CMD "node /app/dist/recognition/dashscope-cli.js ocr {input}"
      OCR_NOTE="DashScope's OCR model (Singapore region)" ;;
    =)
      add MIRABASE_OCR_CMD "node /app/dist/recognition/openai-cli.js ocr {input}"
      OCR_NOTE="$LLM_MODEL reads images and scanned PDF pages" ;;
    *)
      add MIRABASE_OCR_CMD "node /app/dist/recognition/openai-cli.js ocr {input}"
      add MIRABASE_OCR_BASE_URL "$OCR_BASE"
      OCR_NOTE="$LLM_MODEL reads images and scanned PDF pages (through the provider's OpenAI-compatible API)" ;;
  esac
  case "$ASR_BASE" in
    -) ;;
    dashscope)
      add MIRABASE_WHISPER_CMD "node /app/dist/recognition/dashscope-cli.js asr {input}"
      ASR_NOTE="DashScope's transcription model (Singapore region)" ;;
    *)
      add MIRABASE_WHISPER_CMD "node /app/dist/recognition/openai-cli.js asr {input}"
      add MIRABASE_ASR_MODEL "$ASR_MODEL"
      [ "$ASR_BASE" = "$LLM_BASE" ] || add MIRABASE_ASR_BASE_URL "$ASR_BASE"
      ASR_NOTE="$ASR_MODEL" ;;
  esac
  [ "$PROVIDER" != dashscope ] || { add DASHSCOPE_API_KEY "$KEY"; MANAGED="$MANAGED DASHSCOPE_API_KEY"; }
  if [ "$STACK" = starter ]; then
    # The starter runs background steps at once because its stand-in model costs nothing; a real model is paid per call.
    add MIRABASE_AUTO_SUMMARIZE_DELAY_SECONDS 10
    add MIRABASE_AUTO_DISTILL_DELAY_SECONDS 30
  fi
fi
[ "$STACK" != starter ] || MANAGED="$MANAGED MIRABASE_AUTO_SUMMARIZE_DELAY_SECONDS MIRABASE_AUTO_DISTILL_DELAY_SECONDS"

EMBED_NOTE="unchanged"
EMBED_MANAGED="MIRABASE_EMBEDDING MIRABASE_EMBED_URL MIRABASE_EMBED_MODEL MIRABASE_EMBED_API_KEY MIRABASE_EMBED_DIM MIRABASE_EMBED_BATCH_LIMIT MIRABASE_EMBED_MAX_INFLIGHT MIRABASE_EMBED_SEND_DIMENSIONS"
case "$EMBEDDING" in
  "") EMBED_MANAGED="" ;;
  bundled)
    EMBED_NOTE="the bundled local model (Qwen3-Embedding-0.6B, 1024 dimensions)"
    if [ "$STACK" = self-host ]; then
      add MIRABASE_EMBEDDING local; add MIRABASE_EMBED_URL http://embeddings:8080/v1; add MIRABASE_EMBED_MODEL qwen3-embedding-0.6b
      add MIRABASE_EMBED_BATCH_LIMIT 8; add MIRABASE_EMBED_MAX_INFLIGHT 2
    fi ;;
  hash)
    EMBED_NOTE="offline (hash): search ranks by shared words, not by meaning"
    add MIRABASE_EMBEDDING hash ;;
  openai)
    [ -n "${OPENAI_API_KEY:-}" ] || die "--embedding openai needs OPENAI_API_KEY in this shell"
    EMBED_NOTE="OpenAI text-embedding-3-small at 1024 dimensions"
    add MIRABASE_EMBEDDING openai; add MIRABASE_EMBED_URL https://api.openai.com/v1; add MIRABASE_EMBED_MODEL text-embedding-3-small
    add MIRABASE_EMBED_API_KEY "$OPENAI_API_KEY" ;;
  dashscope)
    [ -n "${DASHSCOPE_API_KEY:-}" ] || die "--embedding dashscope needs DASHSCOPE_API_KEY in this shell"
    EMBED_NOTE="DashScope text-embedding-v4 (Singapore region), 1024 dimensions"
    add MIRABASE_EMBEDDING dashscope
    [ "$PROVIDER" = dashscope ] || { add DASHSCOPE_API_KEY "$DASHSCOPE_API_KEY"; MANAGED="$MANAGED DASHSCOPE_API_KEY"; } ;;
  *) die "--embedding must be bundled, hash, openai or dashscope" ;;
esac

cat <<OUT
Plan for the $STACK deployment:
  answers, memories, summaries   $(if [ "$PROVIDER" = none ]; then [ "$STACK" = starter ] && echo "the stand-in model" || echo "none"; else echo "$LLM_MODEL at ${LLM_BASE#*://} ($PROVIDER${KEY_ENV:+, key from \$$KEY_ENV})"; fi)
  text in images (OCR)           $OCR_NOTE
  transcription                  $ASR_NOTE
  embeddings                     $EMBED_NOTE
  reranker                       unchanged (none by default; docs/configuration.md, "Reranking")
OUT
if [ -n "$EMBEDDING" ]; then
  echo "  Changing the embedder re-embeds existing content in the background; search by meaning finds old files again when it is done."
fi
if [ "$ASSUME_YES" = no ]; then
  printf 'Write this to %s and restart the engine? [Y/n] ' "$FILE_NAME"
  read -r answer
  case "${answer:-y}" in y|Y|yes) ;; *) echo "Nothing was changed."; exit 0 ;; esac
fi

# ---- write ------------------------------------------------------------------------------------------------------------
#
# Earlier assignments of the variables this run manages are removed, then the new block is appended; every other line
# of the file is kept as it is.
umask 077
touch "$FILE"
tmp=$(mktemp "$FILE.XXXXXX")
pattern=$(echo "$MANAGED $EMBED_MANAGED" | tr -s ' ' '\n' | sed '/^$/d' | paste -sd'|' -)
grep -Ev "^[[:space:]]*($pattern)=|^# Models, written by scripts/setup-models.sh" "$FILE" >"$tmp" || true
if [ ${#SETTINGS[@]} -gt 0 ]; then
  {
    echo "# Models, written by scripts/setup-models.sh ($PROVIDER). Run it again to change them."
    printf '%s\n' "${SETTINGS[@]}"
  } >>"$tmp"
fi
chmod 600 "$tmp"
mv "$tmp" "$FILE"
if [ "$STACK" = self-host ]; then
  # The one-shot that fetches the bundled model reads these two settings from a file of its own (no secret in it).
  grep -E '^(MIRABASE_EMBEDDING|MIRABASE_EMBED_URL)=' "$FILE" >"$ROOT/.self-host/embed.env" || true
fi
say "wrote $FILE_NAME (mode 0600; the key is in it, keep it out of version control)"

if [ "$RESTART" = no ]; then
  say "not restarted (--no-restart). Apply with: ${COMPOSE[*]} up -d --wait"
  exit 0
fi
[ -n "$(compose ps -q engine 2>/dev/null)" ] || say "the stack is not running; starting it"
say "restarting what changed"
compose up -d --wait
echo
check
