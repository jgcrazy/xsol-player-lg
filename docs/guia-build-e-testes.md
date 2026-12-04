# Guia rápido: build, preview e testes (LG, Tizen, Web, Roku)

Tudo roda a partir da pasta do projeto (`E:\webos-iptv-player-main`), no **Git Bash**
(o `build.sh` é script bash). Onde aparecer `<ip-da-tv>`, troque pelo IP real.

O mesmo código (`src/`) gera **LG, Tizen e Web**. Só muda o "embrulho" de cada
plataforma. Uma correção feita em `src/` vale para as três, mas **cada pacote
precisa ser gerado de novo** para levar a correção. O **Roku é outro projeto**
(BrightScript), em `E:\XSOL-NOVA\06-Nova_IPTV_Roku`: mudanças aqui não chegam nele.

## 0. Primeira vez

```bash
npm install                     # baixa as dependências (só na 1ª vez ou após mudar package.json)
npm install -g @webos-tools/cli # ferramentas ares-* da LG (só na 1ª vez)
```

## 1. Testar no computador (preview)

```bash
npm run preview
```

Abra `http://localhost:3000` no Chrome. É o app inteiro rodando no navegador, com
vídeo pelo hls.js/mpegts.js. Setas = controle remoto, Enter = OK, Backspace/Esc =
voltar. Para parar: `Ctrl+C` no terminal.

É o jeito mais rápido de ver uma mudança de tela. Não substitui a TV: decodificação
de vídeo, faixas de áudio e legendas nativas só se comportam de verdade no aparelho.

## 2. Conferir o código (antes de dar como pronto)

| Comando | O que faz |
|---|---|
| `npm run typecheck` | Erros de TypeScript |
| `npm run lint` | Bloqueia APIs que travam o webOS 4 (Chromium 53) |
| `npm test` | Testes unitários (rápido, ~30 s) |
| `npm run test:e2e` | Testes de navegador (Playwright), ~2 min |
| `npm run test:all` | lint + unitários + e2e |

Um teste só: `npx vitest run src/services/playlist-service.test.ts`

**Cuidado com o e2e:** ele reaproveita o servidor da porta 3000. Se o último build
foi o de produção (`build.sh`), dezenas de testes falham à toa. Antes do e2e rode:

```bash
node esbuild.config.mjs --preview
npm run test:e2e
```

## 3. LG webOS

### Cadastrar a TV (uma vez por TV)

Na TV: abra o app **Developer Mode**, ligue o *Dev Mode Status* e o *Key Server*.
Ele mostra o IP e uma **passphrase** de 6 caracteres.

```bash
ares-setup-device -a minhatv -i "host=<ip-da-tv>" -i "port=9922" -i "username=prisoner" -i "privatekey=minhatv_webos" -i "profile=tv"
ares-novacom --device minhatv --getkey   # pede a passphrase da TV
ares-device -i -d minhatv                # testa: mostra modelo e versão
```

O IP da TV pode mudar (DHCP). Se der timeout, atualize só o IP:
`ares-setup-device -m minhatv -i "host=<novo-ip>"`.

O Developer Mode da LG expira em 50 horas. Abra o app Developer Mode e clique em
*Extend* para renovar.

### Gerar e instalar

```bash
./build.sh                       # gera com.xsol.player_<versão>_all.ipk
./build.sh --install minhatv     # gera, instala e reinicia o app na TV
```

O `--install` fecha e reabre o app. Isso é necessário porque a webOS mantém a
versão antiga na memória se você só abrir de novo.

Comandos avulsos:

```bash
ares-install -d minhatv com.xsol.player_1.0.0_all.ipk
ares-launch  -d minhatv com.xsol.player
ares-launch  -d minhatv --close com.xsol.player
ares-inspect -d minhatv --app com.xsol.player --open   # DevTools do app na TV (console)
```

### Versão

A versão fica **só** no `package.json` (`"version"`). Para subir a versão:
`npm version patch` (1.0.0 → 1.0.1). Nunca edite a versão no `appinfo.json` à mão.

## 4. Samsung Tizen

Precisa do Tizen Studio (`C:\tizen-studio`) e do certificado Samsung (perfil `xsol`).

```bash
npm run tizen:build    # gera Tizen/dist/ (o app + config.xml + tizen-shim.js)
npm run tizen:test     # teste do shim (teclas do controle, sair)
```

Empacotar (PowerShell):

```powershell
C:\tizen-studio\tools\ide\bin\tizen.bat package -t wgt -s xsol -o E:\saida-tizen -- Tizen\dist
```

O perfil `xsol` é obrigatório: o perfil de certificado genérico é recusado
(`Invalid certificate chain`).

### Emulador

```bash
C:/tizen-studio/tools/emulator/bin/em-cli.bat launch -n T-samsung-10.0-x86_64
```

O `tizen install` falha calado no emulador. Instale assim (Git Bash; o nome do
`.wgt` não pode ter espaço):

```bash
export MSYS_NO_PATHCONV=1
sdb push E:/saida-tizen/XSolPlayer.wgt /home/owner/share/tmp/sdk_tools/tmp/x.wgt
sdb shell 0 vd_appinstall XSolPlayer.XSolPlayer /home/owner/share/tmp/sdk_tools/tmp/x.wgt
sdb shell 0 was_execute XSolPlayer.XSolPlayer
```

Não use `sdb shell 0 debug ...`: trava e abre o app com dados separados (sem playlist).
O emulador é lento; não serve para medir desempenho.

### TV Samsung de verdade

Na TV: Apps → digite `12345` → ligue o Developer Mode e informe o IP do PC.

```bash
sdb connect <ip-da-tv>
tizen install -n "XSolPlayer.wgt" -t <nome-do-aparelho> -- E:/saida-tizen
```

O certificado precisa listar o DUID dessa TV. Detalhes e a lista da loja estão em
`Tizen/README.md`.

## 5. Versão Web

```bash
npm run web          # gera WEB/dist/ e serve em http://localhost:8080
npm run web:build    # só gera WEB/dist/ (para subir num servidor)
npm run web:test
```

## 6. Roku (projeto separado)

Pasta: `E:\XSOL-NOVA\06-Nova_IPTV_Roku`. Não usa npm; o pacote é um `.zip` da pasta.

Gerar o pacote (PowerShell, dentro da pasta do Roku):

```powershell
powershell -ExecutionPolicy Bypass -File build\package.ps1   # gera build\channel.zip
```

Use sempre esse script. O `Compress-Archive` do Windows grava o zip com `\`, e o
Roku recusa esse zip.

Instalar num Roku (sideload):

1. No controle do Roku: **Home 3x, Cima 2x, Direita, Esquerda, Direita, Esquerda,
   Direita**. Ative o *Developer Mode*, anote o IP e crie uma senha.
2. No navegador do PC: `http://<ip-do-roku>`, usuário `rokudev` e a senha criada.
3. Em *Development Application Installer*, envie o `build\channel.zip` e clique em
   *Install*. O app abre na hora (só existe um app de desenvolvedor por vez).

Sem Roku físico, dá para usar o **BrightScript Simulator** abrindo o mesmo `channel.zip`.

Para conferir o código: `npx -y brighterscript --root . --no-emit` (alguns erros já
existiam antes).

## 7. Resumo: "mudei o código, e agora?"

| Quero... | Rodo |
|---|---|
| ver a mudança rápido | `npm run preview` → `http://localhost:3000` |
| garantir que não quebrei nada | `npm run typecheck && npm run lint && npm test` |
| levar para a TV LG | `./build.sh --install minhatv` |
| levar para a Samsung | `npm run tizen:build` + `tizen package ...` + instalar |
| levar para a Web | `npm run web:build` |
| levar para o Roku | mudar no projeto do Roku + `build\package.ps1` + sideload |
