#!/data/data/com.termux/files/usr/bin/bash
# Painel do Bot de Figurinhas: menu simples para quem instalou com o instalar.sh.
# Abra digitando: bot
#
# Uma sessão só (o dono do celular). O bot roda em segundo plano com setsid + nohup: continua ligado
# mesmo fechando o painel ou a janela do Termux, e respeita a trava bot.pid (um bot por vez).
#
# Para testes: PAINEL_TESTE=1 pula o termux-wake-lock e deixa ligar o bot sem número conectado.

# Tudo fica dentro de funções e o script só roda na última linha: assim, se a opção "Atualizar"
# trocar este arquivo no meio do caminho, o bash não lê pedaços misturados da versão nova.

BOT_DIR="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
SAIDA_LOG="$BOT_DIR/logs/terminal.log"

# ---------- cores e desenho ----------

if [ -t 1 ]; then
  R=$'\e[0m'; N=$'\e[1m'; F=$'\e[2m'
  VERDE=$'\e[32m'; VERM=$'\e[31m'; AMAR=$'\e[33m'; AZUL=$'\e[36m'; ROXO=$'\e[35m'
else
  R=; N=; F=; VERDE=; VERM=; AMAR=; AZUL=; ROXO=
fi

ok()    { printf '  %s✔%s %s\n' "$VERDE" "$R" "$*"; }
erro()  { printf '  %s✖%s %s\n' "$VERM" "$R" "$*"; }
aviso() { printf '  %s!%s %s\n' "$AMAR" "$R" "$*"; }
passo() { printf '  %s›%s %s\n' "$AZUL" "$R" "$*"; }
texto() { printf '  %s\n' "$*"; }

titulo() {
  printf '\n  %s%s%s\n' "$N$ROXO" "$1" "$R"
  printf '  %s──────────────────────────────%s\n\n' "$F" "$R"
}

pausa() {
  printf '\n  %sAperte Enter para voltar ao menu%s' "$F" "$R"
  read -r _ || exit 0
}

# Pergunta sim/não. $2 = padrão (s ou n), usado quando a pessoa só aperta Enter.
pergunta() {
  local resp dica='[s/N]'
  [ "$2" = s ] && dica='[S/n]'
  printf '  %s %s ' "$1" "$dica"
  read -r resp || exit 0
  resp="${resp,,}"
  [ -z "$resp" ] && resp="$2"
  [[ "$resp" =~ ^s(im)?$ ]]
}

# "7384" segundos -> "2 h 3 min"
tempo_legivel() {
  local s=$1 d h m
  [[ "$s" =~ ^[0-9]+$ ]] || { printf '?'; return; }
  d=$((s / 86400)); h=$((s % 86400 / 3600)); m=$((s % 3600 / 60))
  if [ "$d" -gt 0 ]; then
    [ "$d" -eq 1 ] && printf '1 dia' || printf '%s dias' "$d"
    [ "$h" -gt 0 ] && printf ' e %s h' "$h"
  elif [ "$h" -gt 0 ]; then printf '%s h %s min' "$h" "$m"
  elif [ "$m" -gt 0 ]; then printf '%s min' "$m"
  else printf '%s s' "$s"
  fi
}

# ---------- estado do bot ----------

# Lê o que o src/painel-info.js imprime (CHAVE=valor), sem eval.
carregar_info() {
  SESSAO=eu; PAREADO=0; NUMERO=; ESTADO=; MOTIVO=; DESDE_S=; TOTAL_SESSOES=0; PID=0
  PIDFILE="$BOT_DIR/bot.pid"; LOGFILE="$BOT_DIR/logs/bot.log"
  local linha chave valor
  while IFS= read -r linha; do
    chave="${linha%%=*}"; valor="${linha#*=}"
    case "$chave" in
      SESSAO) SESSAO=$valor ;; PAREADO) PAREADO=$valor ;; NUMERO) NUMERO=$valor ;;
      ESTADO) ESTADO=$valor ;; MOTIVO) MOTIVO=$valor ;; DESDE_S) DESDE_S=$valor ;;
      TOTAL_SESSOES) TOTAL_SESSOES=$valor ;; PID) PID=$valor ;;
      PIDFILE) PIDFILE=$valor ;; LOGFILE) LOGFILE=$valor ;;
    esac
  done < <(cd "$BOT_DIR" && node src/painel-info.js 2>/dev/null)
}

# PID do bot rodando (pela trava bot.pid), ou vazio. Rápido: não chama o node.
pid_do_bot() {
  local pid
  pid=$(tr -dc '0-9' 2>/dev/null < "$PIDFILE")
  [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null && printf '%s' "$pid"
}

# Há quanto tempo (em segundos) o processo está rodando.
tempo_rodando() {
  ps -o etimes= -p "$1" 2>/dev/null | tr -dc '0-9'
}

estado_whatsapp() {
  case "$ESTADO" in
    conectada)    printf '%sconectado%s' "$VERDE" "$R" ;;
    conectando|reconectando) printf '%sconectando…%s' "$AMAR" "$R" ;;
    caída)        printf '%scaiu%s' "$VERM" "$R" ;;
    desconectada) printf '%sdesconectado pelo WhatsApp%s' "$VERM" "$R" ;;
    *)            printf '%sesperando%s' "$AMAR" "$R" ;;
  esac
}

wake_lock()   { [ "${PAINEL_TESTE:-}" = 1 ] && return; command -v termux-wake-lock >/dev/null && termux-wake-lock 2>/dev/null; }
wake_unlock() { [ "${PAINEL_TESTE:-}" = 1 ] && return; command -v termux-wake-unlock >/dev/null && termux-wake-unlock 2>/dev/null; }

# ---------- ações ----------

ligar_bot() { # $1 = "quieto" para não fazer perguntas (usado pelo Atualizar)
  local pid i
  pid=$(pid_do_bot)
  if [ -n "$pid" ]; then
    ok "O bot já está ligado."
    return 0
  fi
  if [ "$PAREADO" != 1 ] && [ "${PAINEL_TESTE:-}" != 1 ]; then
    aviso "Nenhum número conectado ainda."
    texto "Use a opção ${N}1${R} primeiro para conectar seu WhatsApp."
    return 1
  fi

  passo "Pedindo ao Android para não dormir com o bot ligado (wake-lock)..."
  wake_lock

  mkdir -p "$BOT_DIR/logs" && chmod 700 "$BOT_DIR/logs"
  # A saída do terminal só cresce: recomeça o arquivo se passar de 1 MB.
  if [ -f "$SAIDA_LOG" ] && [ "$(wc -c < "$SAIDA_LOG")" -gt 1048576 ]; then
    : > "$SAIDA_LOG"
  fi

  passo "Ligando o bot em segundo plano..."
  # setsid -f: o bot vira uma sessão própria (filho do sistema, não do painel) e não recebe o "desligar"
  # (SIGHUP) quando a janela do Termux fecha. nohup: segurança extra, e o caminho se não houver setsid.
  # O exec não deixa nenhum bash intermediário vivo segurando o terminal.
  if command -v setsid >/dev/null; then
    (cd "$BOT_DIR" && exec setsid -f nohup node src/index.js >> "$SAIDA_LOG" 2>&1 < /dev/null)
  else
    (cd "$BOT_DIR" && exec nohup node src/index.js >> "$SAIDA_LOG" 2>&1 < /dev/null) &
    disown 2>/dev/null
  fi

  # Espera o bot gravar a trava bot.pid (até ~10 s; no celular o node demora para abrir).
  for i in $(seq 1 20); do
    sleep 0.5
    pid=$(pid_do_bot)
    [ -n "$pid" ] && break
  done
  # Confere se ele continuou vivo (se a trava foi recusada ou deu erro ao abrir, ele sai logo).
  [ -n "$pid" ] && sleep 1 && pid=$(pid_do_bot)

  if [ -n "$pid" ]; then
    echo
    ok "${N}Bot ligado!${R}"
    texto "Pode fechar o painel ou o Termux: ele continua rodando."
    texto "${F}Não toque em \"Exit\" na notificação do Termux: isso desliga tudo.${R}"
    return 0
  fi
  wake_unlock
  echo
  erro "O bot não conseguiu ligar. Últimas linhas:"
  echo
  tail -n 12 "$SAIDA_LOG" 2>/dev/null | sed 's/^/    /'
  return 1
}

desligar_bot() {
  local pid i
  pid=$(pid_do_bot)
  if [ -z "$pid" ]; then
    ok "O bot já está desligado."
    wake_unlock
    return 0
  fi
  passo "Desligando o bot..."
  kill -TERM "$pid" 2>/dev/null
  for i in $(seq 1 20); do
    kill -0 "$pid" 2>/dev/null || break
    sleep 0.5
  done
  if kill -0 "$pid" 2>/dev/null; then
    aviso "Ele não respondeu em 10 s. Forçando..."
    kill -KILL "$pid" 2>/dev/null
    sleep 0.5
    # Morreu sem apagar a trava: apaga só se ainda for dele.
    [ "$(tr -dc '0-9' 2>/dev/null < "$PIDFILE")" = "$pid" ] && rm -f "$PIDFILE"
  fi
  wake_unlock
  ok "Bot desligado."
}

conectar_numero() {
  titulo "Conectar meu número"
  if [ "$PAREADO" = 1 ]; then
    ok "Este celular já tem um número conectado: ${N}${NUMERO}${R}"
    texto "Para trocar de número, use a opção ${N}7${R} (desconectar) primeiro."
    return
  fi

  texto "Vou pedir um ${N}código de 8 letras${R} para o WhatsApp."
  texto "Ele vale por uns 3 minutos, então deixe o WhatsApp pronto:"
  echo
  texto "  1. Abra o ${N}WhatsApp${R}"
  texto "  2. Toque em ${N}⋮${R} (três pontinhos) > ${N}Dispositivos conectados${R}"
  texto "  3. ${N}Conectar dispositivo${R}"
  texto "  4. Embaixo da câmera, toque em"
  texto "     ${N}Conectar com número de telefone${R}"
  echo
  texto "Agora digite seu número com DDD, só os números."
  texto "${F}Exemplo: 21999998888 (o 55 do Brasil eu coloco sozinho)${R}"
  echo

  local bruto num ddd resto bonito rc
  printf '  Seu número: '
  read -r bruto || exit 0
  num="${bruto//[^0-9]/}"
  # Só DDD + número (10 ou 11 dígitos; com o 55 seriam 12 ou 13): coloca o código do Brasil.
  # Vale também para DDD 55 (RS): 55 + 9 dígitos = 11, ainda sem o código do país.
  if [ "${#num}" -eq 10 ] || [ "${#num}" -eq 11 ]; then
    num="55$num"
  fi
  # 55 + DDD (2 dígitos, sem zero) + celular de 9 dígitos começando com 9 (ou o antigo, de 8)
  if ! [[ "$num" =~ ^55[1-9][1-9](9[0-9]{8}|[2-9][0-9]{7})$ ]]; then
    echo
    erro "Esse número não parece certo: ${N}${bruto:-vazio}${R}"
    texto "Use o formato 55 + DDD + número. Ex.: ${N}5521999998888${R}"
    return
  fi
  ddd="${num:2:2}"; resto="${num:4}"
  bonito="+55 ($ddd) ${resto:0:${#resto}-4}-${resto: -4}"
  echo
  pergunta "É este número: ${N}${bonito}${R}?" s || { texto "Tudo bem, nada foi feito."; return; }

  echo
  passo "Pedindo o código ao WhatsApp... (pode levar uns segundos)"
  # Ctrl+C aqui cancela só o pareamento, não fecha o painel.
  trap 'true' INT
  (cd "$BOT_DIR" && BOT_PAINEL=1 node src/cli.js add "$SESSAO" "$num")
  rc=$?
  trap 'sair_ctrl_c' INT

  carregar_info
  echo
  if [ "$rc" -eq 0 ] && [ "$PAREADO" = 1 ]; then
    ok "${N}Número conectado!${R}"
    if [ -z "$(pid_do_bot)" ]; then
      echo
      pergunta "Quer ligar o bot agora?" s && { echo; ligar_bot; }
    fi
    echo
    texto "Para usar: no WhatsApp, abra a conversa com ${N}você mesmo${R}"
    texto "(procure seu nome nas conversas) e mande ${N}!menu${R}"
  else
    erro "Não conectou. Escolha a opção 1 de novo para pegar outro código."
  fi
}

mostrar_status() {
  titulo "Status"
  local pid
  pid=$(pid_do_bot)
  if [ -n "$pid" ]; then
    printf '  Bot:       %s● ligado%s há %s\n' "$VERDE" "$R" "$(tempo_legivel "$(tempo_rodando "$pid")")"
  else
    printf '  Bot:       %s○ desligado%s\n' "$VERM" "$R"
  fi
  if [ "$PAREADO" = 1 ]; then
    printf '  Número:    %s\n' "$NUMERO"
    if [ -n "$pid" ]; then
      printf '  WhatsApp:  %s' "$(estado_whatsapp)"
      [ -n "$DESDE_S" ] && printf ' %s(há %s)%s' "$F" "$(tempo_legivel "$DESDE_S")" "$R"
      echo
      [ -n "$MOTIVO" ] && [ "$ESTADO" != conectada ] && printf '  Motivo:    %s\n' "$MOTIVO"
    fi
  else
    printf '  Número:    %snenhum conectado%s (opção 1)\n' "$AMAR" "$R"
  fi

  echo
  if [ "$ESTADO" = desconectada ] && [ "$PAREADO" = 1 ]; then
    aviso "O WhatsApp desconectou este aparelho. Use a 7 e depois a 1."
  elif [ "$ESTADO" = caída ] && [ -n "$pid" ]; then
    aviso "A conexão caiu. Tente desligar (3) e ligar (2) o bot."
  elif [ -z "$pid" ] && [ "$PAREADO" = 1 ]; then
    texto "Para ligar, use a opção ${N}2${R}."
  fi
}

ver_erros() {
  titulo "Últimas 30 linhas do log"
  if [ ! -s "$LOGFILE" ]; then
    texto "Ainda não tem nada no log. Ligue o bot (opção 2) primeiro."
    if [ -s "$SAIDA_LOG" ]; then
      echo; texto "Saída do terminal:"; echo
      tail -n 15 "$SAIDA_LOG" | sed 's/^/    /'
    fi
    return
  fi
  # Linhas de erro em vermelho, quedas em amarelo.
  tail -n 30 "$LOGFILE" | while IFS= read -r l; do
    case "${l,,}" in
      *erro*|*falh*|*error*|*fatal*|*✖*) printf '  %s%s%s\n' "$VERM" "$l" "$R" ;;
      *caiu*|*desconect*|*reconect*)    printf '  %s%s%s\n' "$AMAR" "$l" "$R" ;;
      *)                                printf '  %s\n' "$l" ;;
    esac
  done
}

atualizar_bot() {
  titulo "Atualizar o bot"
  if [ ! -d "$BOT_DIR/.git" ]; then
    erro "Esta pasta não veio do instalador (sem git). Não dá para atualizar daqui."
    return
  fi
  local estava rc
  estava=$(pid_do_bot)
  if [ -n "$estava" ]; then
    passo "Desligando o bot para atualizar (liga de novo no final)..."
    desligar_bot >/dev/null
  fi

  passo "Baixando a versão nova..."
  if ! git -C "$BOT_DIR" pull --ff-only --quiet 2>/dev/null; then
    # Algum arquivo do bot foi mexido aqui no celular: guarda a mudança (git stash) e tenta de novo.
    aviso "Tem arquivo mexido aqui. Guardando a mudança e tentando de novo..."
    git -C "$BOT_DIR" stash push --quiet -m "painel: antes de atualizar $(date +%F_%H%M)" &&
      git -C "$BOT_DIR" pull --ff-only --quiet
  fi
  rc=$?
  if [ "$rc" -eq 0 ]; then
    passo "Instalando o que mudou (npm install)..."
    (cd "$BOT_DIR" && npm install --omit=dev --no-audit --no-fund --loglevel=error >/dev/null) || rc=$?
  fi

  if [ "$rc" -eq 0 ]; then
    ok "Atualizado! Versão: $(git -C "$BOT_DIR" log -1 --format='%h de %cd' --date=format:'%d/%m %H:%M')"
  else
    erro "Não consegui atualizar. Confira a internet e tente de novo."
  fi
  if [ -n "$estava" ]; then
    echo
    carregar_info
    ligar_bot quieto
  fi
  # Recarrega o painel, que pode ter mudado na atualização.
  [ "$rc" -eq 0 ] && { pausa; exec bash "$BOT_DIR/painel-bot.sh"; }
}

desconectar_numero() {
  titulo "Desconectar meu número"
  if [ "$TOTAL_SESSOES" = 0 ]; then
    texto "Nenhum número conectado. Nada a fazer."
    return
  fi
  if [ "$PAREADO" = 1 ]; then
    texto "Número: ${N}${NUMERO}${R}"
    texto "O bot para de responder nele e o aparelho some de"
    texto "\"Dispositivos conectados\" no WhatsApp."
  else
    texto "Tem um pareamento que não terminou. Vou limpar."
  fi
  echo
  pergunta "Tem certeza que quer desconectar?" n || { texto "Tudo bem, nada foi feito."; return; }

  echo
  passo "Desconectando..."
  trap 'true' INT
  (cd "$BOT_DIR" && BOT_PAINEL=1 node src/cli.js remove "$SESSAO" -y)
  local rc=$?
  trap 'sair_ctrl_c' INT
  if [ "$rc" -ne 0 ]; then
    erro "Não consegui desconectar. Veja os erros (opção 5)."
    return
  fi
  # Sem número, o bot ligado não tem o que fazer: desliga.
  carregar_info
  if [ "$TOTAL_SESSOES" = 0 ] && [ -n "$(pid_do_bot)" ]; then
    desligar_bot
  fi
  ok "Pronto. Para conectar de novo, use a opção 1."
}

# ---------- menu ----------

cabecalho() {
  clear 2>/dev/null || printf '\n\n'
  local pid linha
  pid=$(pid_do_bot)
  printf '\n  %s╭──────────────────────────────╮%s\n' "$ROXO" "$R"
  printf '  %s│%s   %sBOT DE FIGURINHAS%s          %s│%s\n' "$ROXO" "$R" "$N" "$R" "$ROXO" "$R"
  printf '  %s╰──────────────────────────────╯%s\n' "$ROXO" "$R"
  if [ -n "$pid" ]; then
    linha="${VERDE}● ligado${R} ${F}há $(tempo_legivel "$(tempo_rodando "$pid")")${R}"
  else
    linha="${VERM}○ desligado${R}"
  fi
  if [ "$PAREADO" = 1 ]; then linha="$linha ${F}·${R} $NUMERO"; else linha="$linha ${F}· sem número${R}"; fi
  printf '  %s\n\n' "$linha"
}

item() { printf '   %s%s%s  %s\n' "$N$AZUL" "$1" "$R" "$2"; }

menu() {
  cabecalho
  item 1 "Conectar meu número"
  item 2 "Ligar o bot"
  item 3 "Desligar o bot"
  item 4 "Status"
  item 5 "Ver últimos erros"
  item 6 "Atualizar o bot"
  item 7 "Desconectar meu número"
  item 0 "Sair"
  echo
}

sair() {
  echo
  if [ -n "$(pid_do_bot)" ]; then
    texto "Até mais! O bot ${VERDE}continua ligado${R} em segundo plano."
  else
    texto "Até mais! (o bot está desligado)"
  fi
  texto "${F}Para voltar ao painel, digite: bot${R}"
  echo
  exit 0
}

sair_ctrl_c() { echo; sair; }

main() {
  if ! command -v node >/dev/null; then
    erro "O Node.js não está instalado. Rode o instalador de novo."
    exit 1
  fi
  if [ ! -f "$BOT_DIR/src/index.js" ]; then
    erro "Não achei o bot em $BOT_DIR. Rode o instalador de novo."
    exit 1
  fi
  trap 'sair_ctrl_c' INT

  local opcao
  while true; do
    carregar_info
    menu
    printf '  Escolha uma opção: '
    read -r opcao || sair
    opcao="${opcao//[^0-9]/}"
    echo
    case "$opcao" in
      1) conectar_numero; pausa ;;
      2) titulo "Ligar o bot"; ligar_bot; pausa ;;
      3) titulo "Desligar o bot"; desligar_bot; pausa ;;
      4) mostrar_status; pausa ;;
      5) ver_erros; pausa ;;
      6) atualizar_bot; pausa ;;
      7) desconectar_numero; pausa ;;
      0) sair ;;
      *) aviso "Opção inválida. Digite um número de 0 a 7."; sleep 1.2 ;;
    esac
  done
}

main "$@"; exit $?
