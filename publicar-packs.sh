#!/data/data/com.termux/files/usr/bin/bash
# Publica os pacotes de figurinhas (pasta packs/) no GitHub: o bot dos amigos busca de lá (!pack).
#
#   bash ~/bot-figurinhas/publicar-packs.sh
#
# Mostra o que vai subir e pede confirmação. Só sobe a pasta packs/ (nada de sessões, logs ou .env):
# se aparecer qualquer arquivo diferente de packs/index.json ou packs/<pacote>/<arquivo>.webp, não publica.
# Os amigos veem os pacotes novos em até ~1 h (cache do bot) depois de publicar.

main() {
  local DIR
  DIR="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
  cd "$DIR" || exit 1

  local R='' N='' F='' VERDE='' VERM='' AMAR=''
  if [ -t 1 ]; then R=$'\e[0m'; N=$'\e[1m'; F=$'\e[2m'; VERDE=$'\e[32m'; VERM=$'\e[31m'; AMAR=$'\e[33m'; fi
  ok()   { printf '  %s[ok]%s %s\n' "$VERDE" "$R" "$*"; }
  erro() { printf '  %s[erro]%s %s\n' "$VERM" "$R" "$*"; }

  printf '\n  %sPUBLICAR PACOTES%s\n  %s------------------------------%s\n\n' "$N" "$R" "$F" "$R"

  if [ ! -d .git ] || ! git remote get-url origin >/dev/null 2>&1; then
    erro "Esta pasta não é o repositório do bot (sem git ou sem GitHub)."; return 1
  fi

  # O que mudou em packs/ (novos, alterados, apagados), sem olhar o resto do repositório.
  local mudancas
  mudancas=$(git status --porcelain --untracked-files=all -- packs/)
  if [ -z "$mudancas" ]; then
    ok "Nada novo para publicar em packs/."; return 0
  fi

  # Trava de segurança: só index.json e figurinhas .webp dentro de packs/<pacote>/.
  local estranhos
  estranhos=$(printf '%s\n' "$mudancas" | cut -c4- | sed 's/^"//; s/"$//; s/.* -> //' |
    grep -vE '^packs/index\.json$|^packs/[a-z0-9][a-z0-9-]{0,39}/[a-z0-9][a-z0-9_-]{0,63}\.webp$')
  if [ -n "$estranhos" ]; then
    erro "Tem arquivo que não é figurinha em packs/. Não vou publicar:"
    printf '%s\n' "$estranhos" | sed 's/^/      /'
    return 1
  fi

  # Confere o index.json e se cada figurinha listada existe, é WebP 512x512 e tem até 1 MB.
  local conferencia
  if ! conferencia=$(node --input-type=module -e '
    import { readFileSync, existsSync, readdirSync } from "node:fs";
    import { parseIndex, checkStickerFile } from "./src/stickerpacks.js";
    let raw;
    try { raw = JSON.parse(readFileSync("packs/index.json", "utf8")); } catch (e) { console.log("index.json inválido: " + e.message); process.exit(1); }
    const index = parseIndex(raw);
    const problems = [];
    for (const p of index.pacotes) {
      for (const f of p.figurinhas) {
        const file = `packs/${p.id}/${f}`;
        if (!existsSync(file)) { problems.push(`${file}: está no index.json mas o arquivo não existe`); continue; }
        const bad = checkStickerFile(readFileSync(file));
        if (bad) problems.push(`${file}: ${bad}`);
      }
      if (existsSync(`packs/${p.id}`)) for (const f of readdirSync(`packs/${p.id}`)) if (!p.figurinhas.includes(f)) problems.push(`packs/${p.id}/${f}: não está no index.json`);
    }
    if (problems.length) { console.log(problems.join("\n")); process.exit(1); }
    for (const p of index.pacotes) console.log(`${p.nome} (${p.id}): ${p.quantidade} figurinha${p.quantidade === 1 ? "" : "s"}`);
  ' 2>&1); then
    erro "Os pacotes têm problema. Nada foi publicado:"
    printf '%s\n' "$conferencia" | sed 's/^/      /'
    return 1
  fi

  printf '  %sVai subir:%s\n' "$N" "$R"
  printf '%s\n' "$mudancas" | while IFS= read -r l; do
    local st="${l:0:2}" f="${l:3}" tam=''
    [ -f "$f" ] && tam=" ($(( ($(wc -c < "$f") + 1023) / 1024 )) KB)"
    case "$st" in
      *D*) printf '    %sapagar%s   %s\n' "$VERM" "$R" "$f" ;;
      '??'|A*|*A) printf '    %snovo%s     %s%s\n' "$VERDE" "$R" "$f" "$tam" ;;
      *) printf '    %smudou%s    %s%s\n' "$AMAR" "$R" "$f" "$tam" ;;
    esac
  done
  printf '\n  %sPacotes depois de publicar:%s\n' "$N" "$R"
  printf '%s\n' "$conferencia" | sed 's/^/    /'
  printf '\n  %sLembre: o repositório é público. Tudo isso fica visível no GitHub.%s\n' "$F" "$R"

  local resp
  printf '\n  Publicar? [s/N] '
  read -r resp || resp=n
  case "${resp,,}" in s|sim) ;; *) echo "  Nada foi publicado."; return 0 ;; esac

  # Commit só de packs/ (mesmo que haja outras coisas preparadas no git, elas não entram).
  local pacotes
  pacotes=$(printf '%s\n' "$mudancas" | cut -c4- | sed -n 's#^packs/\([^/]*\)/.*#\1#p' | sort -u | paste -sd, - | sed 's/,/, /g')
  git add -A -- packs/ &&
    git commit --quiet -m "Pacotes: ${pacotes:-index}" -- packs/ || { erro "Não consegui fazer o commit."; return 1; }

  echo "  Enviando para o GitHub..."
  if ! git push --quiet origin HEAD 2>/dev/null; then
    # O GitHub tem algo que este celular não tem: traz primeiro e tenta de novo.
    echo "  O GitHub tem mudanças novas. Trazendo e tentando de novo..."
    git pull --rebase --autostash --quiet origin "$(git branch --show-current)" >/dev/null 2>&1 &&
      git push --quiet origin HEAD || { erro "Não consegui enviar. O commit ficou guardado aqui; rode de novo mais tarde."; return 1; }
  fi
  ok "Publicado! Os amigos veem no ${N}!pack${R} em até 1 hora."
}

main "$@"; exit $?
