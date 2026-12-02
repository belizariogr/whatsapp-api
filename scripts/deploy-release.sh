#!/usr/bin/env bash
# Publica a API no servidor (bg-api-us) a partir do CI (push na branch "release").
# Variáveis: DEPLOY_HOST, DEPLOY_USER, DEPLOY_PORT (22), DEPLOY_PATH (whatsapp, relativo ao $HOME remoto).
set -euo pipefail

repository_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)"

: "${DEPLOY_HOST:?Configure o secret DEPLOY_HOST}"
: "${DEPLOY_USER:?Configure o secret DEPLOY_USER}"
port="${DEPLOY_PORT:-22}"
remote_path="${DEPLOY_PATH:-whatsapp}"
container_name="whatsapp-api"

case "$remote_path" in
    "" | "/" | "." | *..*)
        echo "DEPLOY_PATH inválido: '$remote_path'" >&2
        exit 1
        ;;
esac

target="$DEPLOY_USER@$DEPLOY_HOST"
ssh_command="ssh -p $port -o BatchMode=yes"

# Arquivos que existem só no servidor: nunca enviados nem apagados pelo --delete.
rsync_excludes=(
    --exclude=.env
    '--exclude=.env.*'
    --exclude=.git
    --exclude=.github
    --exclude=node_modules
    --exclude=logs
    '--exclude=*.log'
    '--exclude=/core'
    '--exclude=/core.*'
)

printf -v quoted_path '%q' "$remote_path"

echo "Criando backup em ~/backups/${remote_path}1 (anterior em ${remote_path}2)..."
$ssh_command "$target" bash -s -- "$quoted_path" <<'REMOTE'
set -euo pipefail
path="$1"
mkdir -p "$HOME/backups"
if [ -d "$HOME/$path" ]; then
    rm -rf "$HOME/backups/${path}2"
    if [ -d "$HOME/backups/${path}1" ]; then
        mv "$HOME/backups/${path}1" "$HOME/backups/${path}2"
    fi
    rsync -a --mkpath "$HOME/$path/" "$HOME/backups/${path}1/" \
        --exclude=node_modules --exclude=logs --exclude=.git --exclude=/core --exclude='/core.*'
fi
REMOTE

echo "Enviando arquivos..."
rsync -az --delete -e "$ssh_command" "${rsync_excludes[@]}" \
    "$repository_dir/" "$target:$remote_path/"

echo "Instalando dependências, migrando e reiniciando o container..."
$ssh_command "$target" bash -s -- "$quoted_path" "$container_name" <<'REMOTE'
set -euo pipefail
path="$1"
container="$2"
cd "$HOME/$path"
bun install --frozen-lockfile
bun run migrate
docker compose up -d --force-recreate

port=$(grep -E '^PORT=' .env 2>/dev/null | tail -1 | cut -d= -f2 | tr -d '"[:space:]' || true)
port="${port:-9000}"
for attempt in $(seq 1 30); do
    status=$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$port/" || true)
    if [ "$status" != "000" ] && [ -n "$status" ]; then
        echo "API respondendo na porta $port (HTTP $status)."
        exit 0
    fi
    sleep 2
done

echo "A API não respondeu na porta $port após o deploy." >&2
docker logs --tail 80 "$container" >&2 || true
exit 1
REMOTE
