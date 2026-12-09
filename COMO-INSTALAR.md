# Como instalar o Bot de Figurinhas

O bot transforma foto, vídeo e GIF em figurinha (até com som) direto no seu WhatsApp.
Ele roda no **seu celular**, pelo app Termux, e só responde **a você**, na conversa com você mesmo.

Você precisa de: celular **Android**, internet (de preferência Wi-Fi) e uns 15 minutos.

---

## 1. Instale o Termux (não use a Play Store)

O Termux da Play Store está desatualizado e **não funciona**. Baixe por um destes:

- **F-Droid:** https://f-droid.org/packages/com.termux/
  (toque em *Baixar APK*, no fim da página)
- **GitHub:** https://github.com/termux/termux-app/releases
  (abra a versão mais nova e baixe o arquivo que termina em **`universal.apk`**)

Abra o arquivo baixado e instale. Se o Android pedir, permita "instalar apps desta fonte".

> Já tem o Termux da Play Store? Desinstale ele antes.

## 2. Rode o instalador

Abra o Termux, **copie o comando abaixo**, cole lá (segure o dedo na tela > *Colar*) e aperte **Enter**:

```
curl -fsSL https://raw.githubusercontent.com/victorklkkk/bot-figurinhas/main/instalar.sh | bash
```

No meio, ele pergunta o **nome do pacote** e do **autor** das suas figurinhas (aparecem quando
alguém toca nelas). Digite o que quiser ou só aperte Enter para usar o padrão. Dá para mudar depois
mandando `!nome Pacote | Autor` no WhatsApp.

Ele mostra cada passo em português. **Não feche o Termux** até aparecer
**✔ Instalação concluída!** (na primeira vez demora uns minutos).

## 3. Conecte seu WhatsApp

1. No Termux, digite **`bot`** e aperte Enter. Abre o painel:
   ```
   [1] Conectar meu número
   [2] Ligar o bot
   [3] Desligar o bot
   ...
   ```
2. Digite **1** (opção [1]), depois seu número com DDD (ex.: `21999998888`).
3. Aparece um **código grande de 8 letras**. No WhatsApp:
   **⋮ (três pontinhos) > Dispositivos conectados > Conectar dispositivo >
   Conectar com número de telefone**, e digite o código.
   Você tem uns 3 minutos. Se passar, é só escolher 1 de novo.
4. Quando aparecer **✔ Número conectado!**, aceite ligar o bot (ou escolha **[2]**).

## 4. Use

No WhatsApp, abra a **conversa com você mesmo** (procure seu próprio nome nas conversas)
e mande **`!menu`**. Exemplos:

- mande uma foto ou vídeo com a legenda **`!fig`** → vira figurinha;
- **`!figsom`** num vídeo → figurinha com som;
- **`!pack`** → lista os pacotes prontos; **`!pack nome`** manda as figurinhas do pacote.

Pode fechar o Termux: o bot continua ligado.

## 5. Para o bot não parar sozinho

- Configurações do Android > **Apps > Termux > Bateria > Sem restrições**.
- **Não toque em "Exit"** na notificação do Termux (isso desliga o bot).
- Se reiniciar o celular, abra o Termux, digite `bot` e escolha **2**.

---

## Atualizações

Quando sair uma versão nova, o bot te manda no WhatsApp: *"Atualização disponível. Abra o Termux, digite bot
e escolha [6]."* O painel também mostra **ATUALIZAÇÃO DISPONÍVEL** no topo. A opção [6] atualiza e, se der
qualquer problema, volta sozinha para a versão que estava funcionando. Pacotes novos de figurinhas chegam
sozinhos, sem precisar atualizar.

## Painel (digite `bot`)

| Opção | O que faz |
|---|---|
| [1] | Conectar meu número |
| [2] | Ligar o bot |
| [3] | Desligar o bot |
| [4] | Status: ligado ou não, número e há quanto tempo |
| [5] | Ver últimos erros |
| [6] | Atualizar o bot |
| [7] | Desconectar meu número |
| [0] | Sair (o bot continua ligado) |

## Deu problema?

- **O bot não responde:** digite `bot` e veja a opção **4**. Se estiver desligado, escolha **2**.
- **"Unable to locate package" ou erro no passo 1:** seu Termux é o da Play Store.
  Instale pela F-Droid ou pelo GitHub (passo 1). Se mesmo assim der erro, rode
  `termux-change-repo`, escolha qualquer servidor e rode o instalador de novo.
- **"[Process completed (signal 9)]" ou o bot some sozinho:** é o Android fechando o Termux.
  Confira a bateria "Sem restrições" (passo 5).
- **O código não funcionou:** escolha **1** de novo para pegar outro.
- **Outra coisa:** escolha **5** no painel, tire um print e mande para quem te passou o bot.

## Bom saber

- **Sua conta fica só no seu celular.** A conexão com o WhatsApp é guardada em
  `~/bot-figurinhas/sessions/` e não vai para lugar nenhum. Não envie essa pasta para ninguém:
  quem tiver ela consegue usar seu WhatsApp.
- O bot **só responde a você**, na conversa com você mesmo. Mensagens de outras pessoas
  e de grupos são ignoradas sem serem lidas.
- O bot não é oficial do WhatsApp. Ele manda poucas mensagens e com calma para evitar
  problemas, mas existe um risco pequeno de o WhatsApp bloquear o número.
- **Para remover tudo:** no painel escolha **7** (desconectar) e depois rode
  `rm -rf ~/bot-figurinhas $PREFIX/bin/bot`.
