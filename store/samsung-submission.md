# XSol Player: material para o Samsung TV Seller Office

Organizado pelas seções do cadastro do app. O que **depende de
você** está marcado com **[VOCÊ]**. As imagens saem de
`node scripts/generate-store-assets.mjs` (ver `store/README.md`).

## Situação em 2026-11-25

- **Enviado para análise:** v1.0.0 "Submitted" em 46 grupos de modelos (2022 a 2026,
  Tizen 6.5 a 10, incluindo os licenciados `_LIC`), lançamento 100%, atualização
  opcional, aceitando defeitos menores.
- País: só Estados Unidos (única opção da conta). Brasil exige parceria com a Samsung
  e classificação MJ/DEJUS.
- Cobrança declarada: "3rd Party Billing". Recursos: só "Player" (H.264, AAC, MPEG-TS,
  HLS, MSE, WebVTT; sem DRM).
- Lista de teste informada ao verificador: `store/test-playlist.m3u` pela URL raw do
  GitHub. **Não apagar nem mover esse arquivo enquanto a análise durar.**
- Testado só no emulador `T-samsung-10.0-x86_64`. **Nunca rodou numa TV real.**
- Riscos conhecidos no envio: política de privacidade só em português (o campo pede
  inglês); lista de teste com um canal, sem filmes, séries ou guia.

## 1. App Package

- Gerar: `npm run tizen:build`, depois
  `tizen package -t wgt -s xsol -o <pasta> -- Tizen\dist`.
- O nome do arquivo não pode ter espaço para o upload; renomear para `xsol.wgt`.
- "Share App Source with Members?": **[VOCÊ]** (só importa se houver outros membros).

## 2. App Images

| Campo | Arquivo |
| --- | --- |
| Logo Asset (PNG RGBA, 1920x1080, 300 kB) | `store/samsung/icon-logo-1920x1080.png` |
| Background Image do ícone (1920x1080, 300 kB) | `store/samsung/icon-background-1920x1080.png` |
| 512x423 Pixels Icon | `store/samsung/icon-512x423.png` |
| Background Image da página do app (JPG, 2 MB) | `store/samsung/detail-background-1920x1080.jpg` |
| Screenshot 1 a 3 (JPG 1920x1080, 500 kB) | `screenshot-1-home`, `screenshot-2-live`, `screenshot-4-movies` (há também `5-series`) |

As capturas usam dados sintéticos e o app atual. A do guia ficou de fora: mostra os
sinos de lembrete, que o build Samsung não tem.

**[VOCÊ]** marcar a declaração de direitos sobre as imagens. Todas foram geradas a
partir do projeto, sem material de terceiros.

## 3. Service Info

- **Category:** Videos.
- **Rating: [VOCÊ].** O app não traz conteúdo próprio; o que aparece vem da lista de
  cada usuário, e há controle parental com PIN.
- **Language:** a interface existe em inglês e português. Hoje só "Portuguese" está
  marcado; para os EUA, marcar também "English".
- **Collect Personal Information: Yes.** O app envia ao painel de ativação um
  identificador do aparelho, o nome do aparelho, a versão e, uma vez por minuto, o que
  está sendo assistido; o servidor vê o IP. Responder "No" seria falso.
- **Seller Information: [VOCÊ]** nome/empresa, e-mail de suporte, site, representante,
  telefone, endereço.
- **DoC (European Accessibility Act):** só para países da UE; não se aplica aos EUA.

## 4. Title/Description on TV

O idioma padrão cadastrado é português. Para os EUA, adicionar inglês.

**App Title:** XSol Player

**Description (EN)**

> XSol Player plays the playlists you already have. Add your M3U or Xtream Codes
> account and browse live channels, the program guide (XMLTV), catch-up, movies and
> series from one remote-friendly screen.
>
> - Live channels grouped and searchable, with favorites, recently watched and a live
>   preview.
> - Program guide with day navigation and catch-up playback.
> - Movies and series with posters, details, continue watching and a watchlist.
> - Subtitles and audio track selection, including online subtitle search with your own
>   provider keys.
> - Parental control with a PIN, and the option to hide categories.
> - Colour-key shortcuts on the remote.
>
> XSol Player does not include or sell any channels or content. You provide your own
> playlist or account.

**Description (PT)**

> O XSol Player reproduz as listas que você já tem. Adicione sua conta M3U ou Xtream
> Codes e navegue por canais ao vivo, guia de programação (XMLTV), reprises, filmes e
> séries em uma tela pensada para o controle remoto.
>
> - Canais ao vivo agrupados e com busca, favoritos, assistidos recentemente e
>   pré-visualização ao vivo.
> - Guia de programação com navegação por dia e reprises.
> - Filmes e séries com pôsteres, detalhes, continuar assistindo e lista de favoritos.
> - Legendas e escolha de faixa de áudio, inclusive busca online de legendas com as suas
>   próprias chaves.
> - Controle parental com PIN e opção de ocultar categorias.
> - Atalhos pelas teclas coloridas do controle.
>
> O XSol Player não inclui nem vende canais ou conteúdo. Você informa a sua própria
> lista ou conta.

**Tags:** `player,m3u,xtream,playlist,live tv` (34 bytes; o limite é 50).

Os textos não citam lembretes nem ponteiro do controle, que o build Samsung não tem
ou que o controle da Samsung não oferece.

## 5. Service Country/Region

- **Country:** United States of America é a única opção da conta.
- **Rating Certification: [VOCÊ]** escolher o sistema e a faixa (para os EUA, ESRB ou
  o próprio "SAMSUNG").

## 6. Billing Info **[VOCÊ]**

A ativação do app é paga fora da TV. Decida entre "Free" e "3rd Party Billing"
(Subscription base) conforme o seu modelo; declarar "Free" com cobrança por fora pode
ser motivo de reprovação.

## 7. App Feature Info

Enviado só com **Player**: cada recurso marcado vira item de teste. Sem anúncios,
sem SSO, sem voz. Ao marcar "Player", o formulário pede a especificação do player:
reprodução por MSE (HLS e MPEG-TS, DASH), sem DRM obrigatório, legendas WebVTT/SRT/ASS.

## 8. Verification Info

- **App Description File:** `store/samsung/app-description-xsol-player.pptx`, no
  modelo da Samsung (v1.42), anexado no envio. O modelo se baixa em "download template file" na própria seção.
- **Geo IP Block:** "Unuse", a não ser que o painel ou as listas de teste bloqueiem
  por país. Se bloquearem, liberar os IPs do laboratório da Samsung (lista no
  checklist) e marcar "Use".
- **Test Account: [VOCÊ].** O testador precisa conseguir ativar o aparelho e ter
  canais. Escreva o passo a passo e forneça acessos em número igual ou maior que o de
  grupos de modelo pedidos, válidos por anos. Modelo:

  > 1. Open the app. The Access screen shows a device code (MAC) and a 6-digit key.
  > 2. [HOW THE TESTER LINKS A PLAYLIST: URL, code or account]
  > 3. Test playlist: [URL OR CODE], valid until [DATE].
