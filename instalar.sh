#!/data/data/com.termux/files/usr/bin/bash
# Instalador do Bot de Figurinhas para o Termux.
#
#   curl -fsSL https://raw.githubusercontent.com/victorklkkk/bot-figurinhas/main/instalar.sh | bash
#
# Primeira vez: atualiza o Termux, instala nodejs/ffmpeg/git, baixa o bot em ~/bot-figurinhas,
# roda o npm install e cria o atalho "bot" (abre o painel).
# Se já estiver instalado: só atualiza (git pull + npm install). A sessão do WhatsApp (sessions/),
# o .env e os logs nunca são apagados.
#
# Variáveis para testes: REPO_URL, BOT_DIR, ATALHO, PULAR_PKG=1 (não roda o pkg).

# Tudo dentro de main(), chamada só na última linha: se a internet cair no meio do download,
# o bash não executa um pedaço do script.

main() {
  local REPO_URL="${REPO_URL:-https://github.com/victorklkkk/bot-figurinhas.git}"
  local BOT_DIR="${BOT_DIR:-$HOME/bot-figurinhas}"
  local PREFIX_DIR="${PREFIX:-/data/data/com.termux/files/usr}"
  local ATALHO="${ATALHO:-$PREFIX_DIR/bin/bot}"
  local TOTAL=5

  local R='' N='' F='' VERDE='' VERM='' AMAR='' AZUL='' ROXO=''
  if [ -t 1 ]; then
    R=$'\e[0m'; N=$'\e[1m'; F=$'\e[2m'
    VERDE=$'\e[32m'; VERM=$'\e[31m'; AMAR=$'\e[33m'; AZUL=$'\e[36m'; ROXO=$'\e[35m'
  fi
  etapa() { printf '\n%s[%s/%s]%s %s%s%s\n' "$AZUL$N" "$1" "$TOTAL" "$R" "$N" "$2" "$R"; }
  info()  { printf '      %s\n' "$*"; }
  ok()    { printf '      %s✔%s %s\n' "$VERDE" "$R" "$*"; }
  aviso() { printf '      %s!%s %s\n' "$AMAR" "$R" "$*"; }
  falhou() {
    printf '\n  %s✖ Parou aqui: %s%s\n' "$VERM$N" "$1" "$R"
    [ -n "${2:-}" ] && printf '    %s\n' "$2"
    printf '\n    Confira a internet e rode o mesmo comando de novo.\n'
    printf '    Se continuar dando erro, mande um print desta tela para quem te passou o bot.\n\n'
    exit 1
  }

  # Nome digitado -> valor seguro para o .env: sem aspas, \, $, `, # (comentário) e quebras de linha;
  # sem espaços nas pontas; até 30 caracteres. Vazio = padrão.
  limpar_nome() {
    local v="$1"
    v="${v//[$'\r\n\t']/ }"
    v="${v//[\"\\\`\$#]/}"
    v="${v#"${v%%[![:space:]]*}"}"; v="${v%"${v##*[![:space:]]}"}"
    printf '%s' "${v:0:30}"
  }

  # Só na primeira instalação: pergunta o nome do pacote e do autor que aparecem ao tocar na figurinha.
  # Rodando por "curl | bash", o teclado é o /dev/tty. Sem teclado (ou para testes): NOME_PACOTE / NOME_AUTOR.
  escolher_pacote() {
    local env_file="$1" pacote="${NOME_PACOTE:-}" autor="${NOME_AUTOR:-}" padrao_p padrao_a l
    padrao_p=$(sed -n 's/^PACK_NAME=//p' "$env_file" | tr -d '"'); padrao_p="${padrao_p:-Figurinhas}"
    padrao_a=$(sed -n 's/^PACK_AUTHOR=//p' "$env_file" | tr -d '"'); padrao_a="${padrao_a:-Bot}"
    if [ -z "$pacote$autor" ] && { exec 3</dev/tty; } 2>/dev/null; then
      exec 3<&-
      echo
      info "${N}Nome das suas figurinhas${R} (aparece quando alguém toca nelas)."
      info "${F}Aperte Enter para usar o padrão. Dá para mudar depois no WhatsApp com !pack${R}"
      printf '      Nome do pacote [%s]: ' "$padrao_p"; read -r pacote </dev/tty || pacote=
      printf '      Nome do autor  [%s]: ' "$padrao_a"; read -r autor </dev/tty || autor=
    fi
    pacote=$(limpar_nome "$pacote"); pacote="${pacote:-$padrao_p}"
    autor=$(limpar_nome "$autor"); autor="${autor:-$padrao_a}"
    # Reescreve só as duas linhas do .env (entre aspas, por causa de espaços).
    {
      while IFS= read -r l || [ -n "$l" ]; do
        case "$l" in
          PACK_NAME=*) printf 'PACK_NAME="%s"\n' "$pacote" ;;
          PACK_AUTHOR=*) printf 'PACK_AUTHOR="%s"\n' "$autor" ;;
          *) printf '%s\n' "$l" ;;
        esac
      done < "$env_file"
      grep -q '^PACK_NAME=' "$env_file" || printf 'PACK_NAME="%s"\n' "$pacote"
      grep -q '^PACK_AUTHOR=' "$env_file" || printf 'PACK_AUTHOR="%s"\n' "$autor"
    } > "$env_file.tmp" && mv "$env_file.tmp" "$env_file"
    ok "Figurinhas com pacote \"$pacote\" e autor \"$autor\"."
  }

  printf '\n  %s╭──────────────────────────────╮%s\n' "$ROXO" "$R"
  printf '  %s│%s %sBOT DE FIGURINHAS%s · instalar %s│%s\n' "$ROXO" "$R" "$N" "$R" "$ROXO" "$R"
  printf '  %s╰──────────────────────────────╯%s\n' "$ROXO" "$R"

  # ---------- conferências ----------
  if [ ! -d /data/data/com.termux ] && [ "${PULAR_PKG:-}" != 1 ]; then
    falhou "isto não parece o Termux." "Este instalador é só para o app Termux no Android."
  fi
  # O Termux da Play Store é antigo (0.101) e não instala mais pacotes.
  case "${TERMUX_VERSION:-}" in
    0.10[0-9]*|'')
      if [ "${PULAR_PKG:-}" != 1 ]; then
        aviso "Seu Termux parece ser o da ${N}Play Store${R}, que está desatualizado."
        aviso "Se der erro, instale o Termux pela F-Droid ou pelo GitHub (veja o guia)."
      fi ;;
  esac

  local ATUALIZAR=0
  [ -d "$BOT_DIR/.git" ] && ATUALIZAR=1
  if [ "$ATUALIZAR" = 1 ]; then
    info "O bot já está instalado: vou só ${N}atualizar${R}."
    info "${F}Seu número conectado e as configurações continuam como estão.${R}"
  fi

  # ---------- 1. Termux ----------
  etapa 1 "Atualizando o Termux"
  if [ "${PULAR_PKG:-}" = 1 ]; then
    info "(pulado: PULAR_PKG=1)"
  else
    info "Isso pode demorar alguns minutos na primeira vez. Não feche o Termux."
    pkg update -y || falhou "não consegui atualizar a lista de pacotes do Termux."
    pkg upgrade -y -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold ||
      falhou "não consegui atualizar o Termux."
    ok "Termux atualizado."
  fi

  # ---------- 2. Programas ----------
  etapa 2 "Instalando os programas (Node.js, ffmpeg, git)"
  if [ "${PULAR_PKG:-}" = 1 ]; then
    info "(pulado: PULAR_PKG=1)"
  else
    local pacotes="ffmpeg git util-linux procps termux-tools"
    # Quem já tem o nodejs-lts (Node 20+) fica com ele; trocar daria conflito.
    local node_major
    node_major=$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)
    if [ "${node_major:-0}" -ge 20 ] 2>/dev/null; then
      info "Node.js $(node -v) já instalado."
    else
      pacotes="nodejs $pacotes"
    fi
    info "Instalando: $pacotes"
    pkg install -y $pacotes || falhou "não consegui instalar os programas."
  fi
  command -v node >/dev/null || falhou "o Node.js não ficou instalado."
  command -v ffmpeg >/dev/null || falhou "o ffmpeg não ficou instalado."
  command -v git >/dev/null || falhou "o git não ficou instalado."
  local major
  major=$(node -p 'process.versions.node.split(".")[0]')
  [ "$major" -ge 20 ] || falhou "o Node.js $(node -v) é antigo demais (precisa do 20 ou mais novo)." "Rode: pkg install nodejs"
  ok "Node.js $(node -v), ffmpeg e git prontos."

  # ---------- 3. Baixar o bot ----------
  if [ "$ATUALIZAR" = 1 ]; then
    etapa 3 "Baixando a versão nova do bot"
    if ! git -C "$BOT_DIR" pull --ff-only --quiet 2>/dev/null; then
      # Algum arquivo do bot foi mexido no celular: guarda a mudança (git stash) em vez de apagar.
      aviso "Tem arquivo mexido na pasta do bot. Guardando a mudança e tentando de novo..."
      git -C "$BOT_DIR" stash push --quiet -m "instalador: antes de atualizar $(date +%F_%H%M)" &&
        git -C "$BOT_DIR" pull --ff-only --quiet ||
        falhou "não consegui atualizar o bot."
    fi
    ok "Bot atualizado."
  else
    etapa 3 "Baixando o bot"
    if [ -e "$BOT_DIR" ]; then
      # Pasta com o mesmo nome que não veio do instalador: guarda em vez de apagar.
      local antiga
      antiga="$BOT_DIR.antiga-$(date +%Y%m%d-%H%M%S)"
      mv "$BOT_DIR" "$antiga" || falhou "já existe $BOT_DIR e não consegui mudar o nome dela."
      aviso "Já existia uma pasta $BOT_DIR. Guardei como: $antiga"
    fi
    git clone --depth 1 --quiet "$REPO_URL" "$BOT_DIR" || falhou "não consegui baixar o bot." "Endereço: $REPO_URL"
    ok "Bot baixado em $BOT_DIR"
  fi
  chmod +x "$BOT_DIR/painel-bot.sh" "$BOT_DIR/instalar.sh" 2>/dev/null

  # Configurações e pastas privadas (sessão do WhatsApp = controle do número: só este usuário lê).
  if [ ! -f "$BOT_DIR/.env" ] && [ -f "$BOT_DIR/.env.example" ]; then
    cp "$BOT_DIR/.env.example" "$BOT_DIR/.env"
    escolher_pacote "$BOT_DIR/.env"
  fi
  [ -f "$BOT_DIR/.env" ] && chmod 600 "$BOT_DIR/.env"
  mkdir -p "$BOT_DIR/sessions" "$BOT_DIR/logs" && chmod 700 "$BOT_DIR" "$BOT_DIR/sessions" "$BOT_DIR/logs"

  # ---------- 4. Dependências ----------
  etapa 4 "Instalando as peças do bot (npm install)"
  info "Pode levar uns minutos..."
  (cd "$BOT_DIR" && npm install --omit=dev --no-audit --no-fund --loglevel=error) ||
    falhou "o npm install deu erro."
  ok "Peças instaladas."

  # ---------- 5. Atalho ----------
  etapa 5 "Criando o atalho \"bot\""
  if [ -f "$ATALHO" ] && ! grep -q 'painel-bot.sh' "$ATALHO" 2>/dev/null; then
    mv "$ATALHO" "$ATALHO.antigo"
    aviso "Já existia um comando \"bot\". Guardei como $(basename "$ATALHO").antigo"
  fi
  mkdir -p "$(dirname "$ATALHO")"
  cat > "$ATALHO" <<EOF || falhou "não consegui criar o atalho."
#!$PREFIX_DIR/bin/bash
# Atalho do Bot de Figurinhas (criado pelo instalar.sh): abre o painel.
exec bash "$BOT_DIR/painel-bot.sh" "\$@"
EOF
  chmod 700 "$ATALHO"
  ok "Pronto: digite ${N}bot${R} para abrir o painel."

  # ---------- fim ----------
  printf '\n  %s%s✔ %s%s\n\n' "$VERDE" "$N" "$([ "$ATUALIZAR" = 1 ] && echo 'Atualização concluída!' || echo 'Instalação concluída!')" "$R"
  if [ "$ATUALIZAR" = 1 ]; then
    printf '  Se o bot estava ligado, desligue (3) e ligue (2) no painel\n  para ele usar a versão nova.\n\n'
  else
    printf '  %sPróximos passos:%s\n' "$N" "$R"
    printf '    1. Digite %sbot%s e aperte Enter\n' "$N" "$R"
    printf '    2. Escolha %s1%s para conectar seu WhatsApp\n' "$N" "$R"
    printf '    3. Escolha %s2%s para ligar o bot\n' "$N" "$R"
    printf '    4. No WhatsApp, mande %s!menu%s na conversa com você mesmo\n\n' "$N" "$R"
    printf '  %sDica: nas configurações do Android, deixe o Termux com bateria\n' "$F"
    printf '  "sem restrições" para o bot não parar com a tela apagada.%s\n\n' "$R"
  fi

  # Rodando por "curl | bash", a entrada é o próprio script: o painel lê do teclado (/dev/tty).
  if { exec 3</dev/tty; } 2>/dev/null; then
    exec 3<&-
    local resp
    printf '  Abrir o painel agora? [S/n] '
    read -r resp </dev/tty || resp=n
    case "${resp,,}" in
      ''|s|sim) exec bash "$BOT_DIR/painel-bot.sh" </dev/tty ;;
    esac
  fi
}

main "$@"; exit $?
