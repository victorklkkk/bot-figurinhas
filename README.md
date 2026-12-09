# Bot de Figurinhas (WhatsApp)

Cria figurinhas **estáticas**, **animadas** e **com som** (o formato novo do WhatsApp com ícone de alto-falante,
que toca o áudio quando alguém toca na figurinha). Feito com Baileys 7.1.1 + ffmpeg e roda no Termux.

> **Quer instalar no seu celular?** Siga o guia [COMO-INSTALAR.md](COMO-INSTALAR.md): um comando instala tudo
> e o painel (`bot`) faz o resto, sem precisar saber programar.

## Comandos

Todos funcionam de dois jeitos: **mandando a mídia com o comando na legenda** ou **respondendo (marcando) uma mídia**
com o comando. Sem mídia, o bot responde: *"Mande ou marque uma imagem/vídeo com o comando."*

| Comando | O que faz |
|---|---|
| `!menu` | Lista os comandos. |
| `!fig` | Foto, GIF, vídeo ou figurinha vira figurinha **inteira, sem cortar** (sobras transparentes). Vídeo vira animada (até 10 s / 500 KB). |
| `!figq` | Figurinha **quadrada, cortada no centro**. |
| `!figsom` | Vídeo com som vira **figurinha com som**, sem cortar (até 10 s). Numa foto/figurinha, o bot pede um áudio depois (ou o contrário). |
| `!figsomq` | Figurinha com som, cortada em quadrado. |
| `!figsom 12` / `!figsom 1:05` | Começa no segundo 12 / em 1min05 do vídeo (vale para `!fig`, `!figq` e `!figsomq` também). |
| `!toimg` | Responda uma figurinha para receber ela como imagem (PNG). Animada: manda o primeiro quadro. |
| `!nome Pacote \| Autor` | Muda o nome do pacote e o autor das **suas** próximas figurinhas (fica salvo em `sessions/<nome>/packs.json`). `!nome` mostra o atual, `!nome padrão` volta ao do `.env`. |
| `!pack` | Lista os **pacotes prontos** (nome e quantidade). |
| `!pack nome` | Manda as figurinhas do pacote, uma por uma (2–4 s entre cada, no máximo 15). Um pacote por vez; o mesmo pacote só de novo depois de 2 min. |
| `!salvar nome` | **Só com `PACK_EDITOR=1`.** Respondendo uma figurinha: guarda em `packs/<nome>/` e atualiza o `packs/index.json`. |
| `!audio` | Responda uma figurinha com som para receber só o áudio. |
| `!cancelar` · `!ping` | Cancela pedido pendente · teste. |

A palavra `corta` depois de `!fig`/`!figsom` continua funcionando (é o mesmo que `!figq`/`!figsomq`).

**Enquadramento**
- **Padrão (contain):** a imagem inteira cabe em 512x512, sem cortar, com fundo transparente nas sobras
  (`format=rgba,scale=512:512:force_original_aspect_ratio=decrease:flags=lanczos,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=black@0`).
- **Corte (`q`):** redimensiona **antes** de cortar (`scale=...:force_original_aspect_ratio=increase:flags=lanczos,crop=512:512`),
  sem perder nitidez.
- Vídeo ou foto **quadrado ou quase quadrado** (diferença de até 8%, `NEAR_SQUARE_PERCENT`): só redimensiona
  para 512x512, sem borda e sem corte.

**Qualidade**
- Estática: `libwebp -q:v 90` (só desce se passar de 500 KB, o que é raríssimo).
- Animada: começa em **15 fps / q75**, loop infinito, até **10 s**, sempre tentando manter o vídeo inteiro.
  O alvo da comum é **490 KB** (`STICKER_TARGET_KB`; o limite é 500 KB) e o da com som é 950 KB somando figurinha
  e áudio. Se não couber:
  1. desce a escada com a duração inteira: 12 fps/q70 → 10/q60 → 10/q50 → 8/q50 → **8 fps/q35**, com
     **denoise leve** (`hqdn3d`) a partir do 2º degrau. O tamanho do 1º degrau já diz qual degrau deve caber,
     então o bot pula direto para ele;
  2. só se nem 8 fps / q35 couber, **encurta** com **busca binária** pela **maior duração que cabe**;
  3. no máximo **8 conversões** ffmpeg por figurinha.
- Se a figurinha final ficar com **menos de 70% da duração enviada**, o bot avisa no chat (e diz por quê:
  vídeo pesado demais ou acima do máximo de 10 s).
- O denoise só é usado em vídeo: em figurinha/imagem animada ele apagaria a transparência.
- Compressão: `-compression_level 5` (`WEBP_COMPRESSION_LEVEL`). O 6 deixa o arquivo só ~1% menor, mas no celular
  é ~25x mais lento (minutos por figurinha).
- Toda figurinha leva o **EXIF** com nome do pacote e autor (os do `!nome` ou `PACK_NAME`/`PACK_AUTHOR`).

**Melhor resultado:** corte o vídeo antes de mandar, **quadrado (1:1) e curto**. Vídeo muito detalhado
(muita coisa mudando em todo quadro) pesa mais e pode ser encurtado para caber em 500 KB.

## Pacotes prontos (`!pack`)

Os pacotes ficam no próprio repositório, em `packs/`:

```
packs/
  index.json            lista: id, nome, descrição, quantidade e arquivos de cada pacote
  memes/
    3f9a1c0b2d4e5f67.webp   (o nome é o hash do conteúdo: um arquivo nunca muda)
```

O bot busca o `index.json` e as figurinhas em `raw.githubusercontent.com/victorklkkk/bot-figurinhas/main/packs/`
(`PACKS_URL`), com cache em `data/packs-cache/`. A lista é revalidada a cada 1 h; sem internet, vale o cache.
Assim **pacotes novos chegam nos amigos sem atualizar o bot**. Tudo que vem da internet é conferido: nomes de
arquivo sem `../`, WebP válido, 512x512 e no máximo 1 MB por figurinha. Ao enviar, cada figurinha ganha o
nome/autor do `!nome` de quem pediu.

**Criar pacotes (só no celular do dono do repositório):**
1. No `.env`: `PACK_EDITOR=1` (o instalador nunca ativa isso; nos amigos fica desligado e o `!salvar` nem aparece).
2. No WhatsApp, responda uma figurinha com `!salvar memes` (ou `!salvar Memes Engraçados | descrição` ao criar).
   O bot tira os metadados da figurinha (nome do pacote/autor originais) antes de salvar.
3. Com `PACK_EDITOR=1`, o `!pack` lê a pasta local: dá para conferir antes de publicar.
4. Publique: `bash ~/bot-figurinhas/publicar-packs.sh`. Ele mostra o que vai subir, confere o `index.json` e as
   figurinhas, só aceita arquivos dentro de `packs/` e pede confirmação antes do commit e do push.

**O repositório é público:** tudo que você salvar fica visível no GitHub. Evite figurinhas com rosto ou dados de
outras pessoas, ou com direitos autorais.

## Aviso de atualização

Ao ligar (30 s depois, para dar tempo de conectar) e a cada 6 h (`UPDATE_CHECK_HOURS`), o bot faz um `git fetch`
silencioso e compara com o `main` do GitHub. Se houver versão nova, manda **uma** mensagem no chat "Você" do dono:
*"Atualização disponível. Abra o Termux, digite bot e escolha [6]."* (no máximo um aviso por versão, controlado em
`data/update.json`). O aviso vai só para a sessão dona: `UPDATE_NOTIFY_SESSION`, ou a única sessão, ou
`LEGACY_SESSION_NAME` se houver várias. Celular à frente do GitHub (commits não publicados) não conta como
atualização. O painel mostra **ATUALIZAÇÃO DISPONÍVEL** no topo.

A opção **[6]** do painel desliga o bot, faz `git pull` e `npm install`, confere a versão nova e religa. Se
qualquer passo falhar (inclusive o bot não ficar de pé), ela **volta sozinha para a versão anterior**
(`git reset --hard` para o commit antigo + `npm install`) e religa. Com `PACK_EDITOR=1` e figurinhas ainda não
publicadas, ela não atualiza (o `reset` apagaria as figurinhas).

## Vários números num processo só

O bot roda **o seu número e os dos seus amigos ao mesmo tempo**, num processo só (gasta bem menos memória que um
processo por número). Cada número é uma **sessão**, com tudo separado:

```
sessions/
  victor/
    auth/          chaves do WhatsApp deste número (quem tiver esta pasta controla o número!)
    packs.json     pacote/autor do !nome
    tmp/           arquivos de cada pedido (apagados logo depois do envio)
    session.json   número e data de criação
    status.json    conectada / caída / desconectada (usado pelo npm run list)
  joao/
    ...
```

| Comando no terminal | O que faz |
|---|---|
| `npm start` | Liga o bot com **todas** as sessões pareadas. |
| `npm run add -- <nome> <numero>` | Cria a sessão e mostra o **código de pareamento em letras grandes**. |
| `npm run list` | Lista as sessões e o status de cada uma (conectada, caída, desconectada, não pareada). |
| `npm run remove -- <nome>` | Desconecta o aparelho no WhatsApp e apaga a sessão (pede confirmação; `-y` pula). |

O nome da sessão aceita letras minúsculas, números, `-` e `_` (ex.: `joao`, `maria_2`). O número vai com DDI e
DDD, só dígitos (ex.: `5521999998888`). Na tela e no log o número aparece mascarado (`5521•••••8888`).

**Quedas isoladas.** Se uma sessão cair com **440** (outra conexão abriu a mesma sessão) ou for **desconectada
pelo WhatsApp** (loggedOut), **só ela para**. As outras seguem funcionando. O log mostra qual caiu, por exemplo:
`[joao] CAIU: outra conexão abriu esta sessão (440). As outras sessões seguem.`, e o `npm run list` mostra o motivo.
Nas quedas comuns (internet), a sessão reconecta sozinha esperando 2 s, 4 s, 8 s, 16 s e depois 30 s.

**Só um bot por vez.** A trava `bot.pid` continua global: se já houver um bot rodando, o segundo `npm start`
avisa e não inicia. `add`, `list` e `remove` funcionam com o bot ligado ou desligado. Com ele ligado, o `add`
e o `remove` avisam o bot (sinal `SIGUSR2`), que abre ou fecha a sessão **sem reiniciar** as outras.

### Passo a passo: parear um amigo

1. **Combine com o amigo** e explique que a sessão dele vai ficar guardada no seu celular. Quem tiver a pasta
   `sessions/<nome>/` controla o WhatsApp dele.
2. No Termux (com o bot ligado ou não):
   ```bash
   npm run add -- joao 5521999998888
   ```
3. O terminal mostra um código grande de 8 letras, por exemplo:
   ```
    ███   ████     █     ███
   █   █  █   █   ██    █   █
   █████  ████     █      ██      ← 4 letras por linha
   ...
         AB12-ZK90
   ```
4. **No celular do amigo:** WhatsApp > ⋮ (ou Configurações) > **Dispositivos conectados** > **Conectar
   dispositivo** > **Conectar com número de telefone** e digitar o código. O código vale por uns 3 minutos.
   Se passar disso, o `add` desiste sem salvar nada; é só rodar de novo para pegar outro código.
5. Quando aparecer `✔ Sessão "joao" pareada!`:
   - bot **ligado**: ele abre a sessão nova sozinho;
   - bot **desligado**: rode `npm start`.
6. Confira com `npm run list` se aparece `joao ... conectada`.
7. O amigo usa o bot mandando `!menu` no **chat "Você" dele** (a conversa com ele mesmo; procure o próprio nome
   nas conversas do WhatsApp).

Para tirar o amigo: `npm run remove -- joao`. O aparelho some de "Dispositivos conectados" no celular dele e a
pasta é apagada. Se o amigo desconectar pelo celular, a sessão dele aparece como `DESCONECTADA` no `list`; para
parear de novo, rode `remove` e depois `add`.

### Migração da sessão antiga (`auth/`)

Na primeira vez que o bot liga nesta versão, se existir a pasta `auth/` antiga, ela é **movida** para
`sessions/victor/auth/` (e `data/packs.json`, se existir, para `sessions/victor/packs.json`). Não precisa parear
de novo. Antes de mover, o bot garante uma cópia em `backup-antes-sessoes/` (fora do git). Depois de confirmar que
a sessão conectou (`npm run list` mostra `victor ... conectada` e o `!menu` responde), apague o backup:
`rm -rf backup-antes-sessoes`. **Não** coloque o backup de volta com o bot rodando: duas cópias das mesmas chaves
em uso dessincronizam a criptografia. O nome usado na migração pode ser trocado com `LEGACY_SESSION_NAME` no `.env`.

## Privacidade

- **Cada sessão só responde ao próprio dono, no chat "Você" dele.** Mensagens de outras pessoas, de grupos e até
  comandos do próprio dono digitados no chat de outra pessoa são ignorados em silêncio: sem resposta e sem reação.
- Esse filtro é a **primeira coisa** que o bot faz: mensagem de outra conversa é descartada sem ler o texto, sem
  baixar mídia e sem gravar nada (nem no log, nem em disco). Um `!figsom` esperando áudio só aceita o áudio do
  dono no chat "Você".
- O bot não pede o histórico de conversas ao conectar.
- **O log mostra só: sessão, comando, tempo e erro.** Exemplo:
  ```
  2026-12-09 14:02:11 [victor] !figsom
  2026-12-09 14:02:19 [victor] !figsom · pronto em 7.9s
  2026-12-09 14:03:40 [joao] !fig · recusado em 0.4s: Arquivo grande demais (máximo 40 MB).
  ```
  Nada de número, ID de conversa ou texto de mensagem. Detalhes técnicos da conversão (tamanho, fps, qualidade)
  só aparecem com `LOG_DETAILS=true`.
- O log interno do Baileys fica limitado a `LOG_LEVEL=error` no máximo (`info`/`debug` gravariam conteúdo de
  mensagens, por isso são recusados).

Os testes conferem isso: mensagens de outras conversas não geram download, nem resposta, nem linha de log.

## Anti-ban e desempenho

- **Atraso aleatório de 1 a 3 s** antes de cada mensagem que o bot manda (resposta, reação, figurinha).
  Ajustável com `REPLY_DELAY_MIN_MS` / `REPLY_DELAY_MAX_MS`.
- **No máximo 1 ffmpeg por vez no total**, somando todas as sessões, para não travar nem esquentar o celular.
  Os pedidos esperam a vez na ordem de chegada. Download e envio de outras sessões continuam enquanto isso.
- Por sessão continuam valendo: fila (`MAX_QUEUE`), um pedido por vez por pessoa e o **disjuntor**: no máximo
  `MAX_JOBS_PER_MINUTE` figurinhas por minuto (padrão 6). Passou disso, o bot fica em silêncio e reage com 🛑 uma
  vez no chat "Você".
- Proteções contra loop (o WhatsApp devolve ao bot o que ele manda no chat "Você"): toda mensagem do bot ganha um
  ID **antes** de sair, e o eco com esse ID é descartado. O áudio que o próprio bot mandou nunca completa um `!figsom`.
- Pedidos feitos com o bot desligado são ignorados quando ele liga (não sai uma rajada de figurinhas de uma vez).

## Instalação (Termux)

**Jeito fácil (amigos):** `curl -fsSL https://raw.githubusercontent.com/victorklkkk/bot-figurinhas/main/instalar.sh | bash`
e depois `bot` para abrir o painel (uma sessão só, a do dono do celular). Detalhes em [COMO-INSTALAR.md](COMO-INSTALAR.md).

**Manual (várias sessões):**

```bash
pkg install nodejs ffmpeg
cd ~/bot-figurinhas
npm install
cp .env.example .env
nano .env                                  # PACK_NAME / PACK_AUTHOR e limites (opcional)
npm run add -- victor 5521999998888        # seu número (pule se já tiver a pasta auth/ antiga)
npm start
```

Abra o chat **"Você"** (pesquise seu próprio nome/número nas conversas) e mande `!menu`.

Para o Android não matar o bot com a tela apagada, rode `termux-wake-lock` antes de `npm start`.
Para ficar online 24 h sem o celular, use uma VPS.

## Importante

- **Risco de ban.** O Baileys não é oficial. O bot só manda mensagens no chat "Você" de cada dono, com atraso
  aleatório, o que reduz o risco, mas não zera. E são números principais (o seu e os dos seus amigos): avise
  quem você parear.
- **A pasta `sessions/` (e `backup-antes-sessoes/`) contém as sessões do WhatsApp.** Quem tiver essas pastas
  controla os números. Nunca envie, nunca suba para o GitHub (já estão no `.gitignore`, com permissão 700).
- A figurinha com som usa um formato recente que o WhatsApp ainda não documentou. Se ele mudar o formato e o
  envio falhar, o bot manda **figurinha + mensagem de voz** automaticamente.
- Figurinha com som acima de ~1 MB (figurinha + áudio) não pode ser reencaminhada. O limite padrão é 950 KB
  (`SOUND_MAX_TOTAL_KB`).
- Pelas notícias, o app do WhatsApp limita a 5 s o som que *você* cria. O projeto de referência testou
  figurinhas mais longas, como as do bot, e elas tocaram. Se alguma versão do app não tocar, diminua `SOUND_MAX_SECONDS`.

## Logs

Tudo vai para **`logs/bot.log`** (com data e hora), além do terminal. Cada linha começa com `[nome-da-sessão]`.

```bash
npm run logs        # ou: tail -f logs/bot.log
```

Erros saem com o caminho completo (stack). Quando o ffmpeg falha, o log grava também o comando e a saída de erro
dele; no chat aparece só uma mensagem curta. O arquivo é girado ao passar de 5 MB (`LOG_MAX_MB`) e guarda 3
arquivos. Com `LOG_LEVEL=error`, erros internos do Baileys vão para `logs/baileys.log`.

## Áudio da figurinha com som

O áudio **sempre** é reconvertido com ffmpeg, nunca copiado, para o formato que funcionou no celular:
**OGG Opus, 48000 Hz, mono, começando no tempo 0**. Antes de enviar, o bot confere o arquivo com ffprobe
(contêiner, codec, Hz, canais, início, duração) e decodifica o arquivo inteiro. Se algo estiver fora do padrão,
não envia e registra o motivo no log. Também:
- se o áudio do vídeo começa atrasado em relação à imagem, o começo vira silêncio (fica sincronizado e o arquivo
  começa no 0);
- se o vídeo tem mais de uma faixa de áudio, usa a que tem som;
- se o trecho é só silêncio, avisa em vez de mandar uma figurinha muda.

## Testes

```bash
npm test
```

Os testes geram vídeos com ffmpeg e verificam a conversão, os limites de peso, o EXIF do pacote, a mensagem
codificada no protobuf do Baileys (campos 134, 26 e 74) e o fluxo completo do bot com um WhatsApp simulado.
Também cobrem as sessões: quedas isoladas (440 e loggedOut), reconexão, migração de `auth/` com backup, remoção,
privacidade (nada de outras conversas é lido, baixado ou logado), atraso de 1–3 s e no máximo 1 ffmpeg por vez.

## Estrutura

```
instalar.sh         instalador para o Termux (curl ... | bash): pacotes, clone, npm install, atalho "bot"
painel-bot.sh       painel numerado (comando "bot"): conectar, ligar/desligar em segundo plano, status, log
src/painel-info.js  estado para o painel (sessão, número mascarado, PID), sem carregar o Baileys
src/index.js        liga o bot: trava bot.pid, migração de auth/, abre todas as sessões, sinal SIGUSR2
src/sessions.js     sessões: pastas, migração, conexão e reconexão de cada número, quedas isoladas
src/cli.js          npm run add / list / remove
src/bigtext.js      código de pareamento em letras grandes
src/lock.js         trava bot.pid (um bot por vez) e espera da reconexão
src/bot.js          comandos (só chat "Você" do dono), fila, atraso anti-ban, figurinha comum, com som e !toimg
src/limiter.js      no máximo 1 ffmpeg por vez no processo inteiro
src/packs.js        !nome: pacote/autor, salvo em sessions/<nome>/packs.json
src/stickerpacks.js !pack (pacotes prontos do GitHub com cache) e !salvar (editor)
src/updates.js      aviso de atualização (git fetch ao ligar e a cada 6 h, 1 aviso por versão)
publicar-packs.sh   publica a pasta packs/ no GitHub (mostra o que vai subir e pede confirmação)
packs/              pacotes prontos: index.json + <pacote>/<hash>.webp
src/soundsticker.js formato da figurinha com som (sidecar, mediaDomainInfo, envelope)
src/media.js        ffmpeg: WebP 512x512 com escada de qualidade, áudio OGG Opus mono 48 kHz
src/exif.js         nome do pacote/autor dentro do WebP
src/messages.js     leitura de mensagens, mídia respondida, download com limite
src/logger.js       log com o nome da sessão (sessão, comando, tempo, erro)
```
