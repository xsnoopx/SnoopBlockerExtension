# Snoop Blocker — extensão Chrome/Edge

> Bloqueador de anúncios e rastreadores (Manifest V3) com Snoop List, cosméticos, scriptlets e seletor de elemento.

Página do app: <https://snoop-apps.pages.dev/#apps>  
Release: <https://snoop-apps.pages.dev/downloads/SnoopBlocker-1.0.13.zip>  
Android (VPN local por DNS): <https://github.com/xsnoopx/SnoopBlockerAndroid>

## Instalar

1. Baixe `SnoopBlocker-1.0.13.zip` e extraia em uma pasta que você não vá apagar (por exemplo `Documentos\SnoopBlocker`).
2. Abra `chrome://extensions` (ou `edge://extensions`).
3. Ative o **Modo do desenvolvedor** no canto superior direito.
4. Clique em **Carregar sem compactação** e selecione a pasta extraída (a que tem o `manifest.json`).
5. Fixe o ícone do Snoop Blocker na barra de extensões.

O `.crx` é uma alternativa para quem já usa extensões fora da loja. No Chrome estável, o ZIP com **Carregar sem compactação** é o caminho que funciona sem bloqueios.

## Release 1.0.13

- ZIP: `SnoopBlocker-1.0.13.zip` — 13.161.560 bytes (aprox. 12,6 MB)
- SHA-256 do ZIP: `a1eb2ee87dab69380fc5704076a7e8278834f723e8ad97bbdd264fad8d796dca`
- CRX: `SnoopBlocker-1.0.13.crx` — 13.161.576 bytes
- Manifest V3, Chrome/Edge 121+

## Novidades da 1.0.13

### Acabou o sequestro de clique no skidrowreloaded.com

- O site instala um `div#dontfoid` transparente, fixo, do tamanho da tela, com `z-index: 2147483647`. Ele come o clique seguinte e abre um popunder em outra aba: o link de download (1fichier, gofile, pixeldrain, clicknupload, datanodes) nunca abre.
- O `src/skidrow.js` roda no mundo da página em `document_start`, remove o `div#dontfoid` e as zonas de anúncio que ficam por cima, a cada 500 ms.
- O `src/guard.js` roda no mundo isolado e barra o `window.open` do popunder, reembrulhando a função a cada 30 ms para vencer as trocas do próprio site.
- O clique volta a abrir o link de verdade, sem abrir aba de propaganda.

### Continua da 1.0.12

- Anti-adblock do Xerife Tech neutralizado (o aviso vermelho do MDP Deblocker não aparece mais).
- Snoop List com 236.986 regras, cosméticos por domínio, scriptlets e seletor de elemento.

## Estrutura

| Caminho | O que é |
| --- | --- |
| `manifest.json` | manifesto MV3 (permissões, content scripts, regras estáticas) |
| `src/background.js` | service worker: listas, cosméticos, DNR, auto-update |
| `src/content.js` | seletor de elemento, zapper, cosméticos aplicados na página |
| `src/early.js`, `src/xerifetech.js` | correções que rodam no mundo da página em `document_start` |
| `src/skidrow.js` | neutraliza o sequestro de clique do skidrowreloaded.com |
| `src/guard.js` | barra popunders via `window.open` no mundo isolado |
| `src/popup.html/.js/.css` | popup (switch do site, opções, Pix) |
| `src/options.html/.js/.css` | painel completo: listas, filtros, allowlist, sites bloqueados |
| `rules/snoop.json` | regras DNR compiladas da Snoop List |
| `data/` | base-filters, cosméticos compilados e meta da build |
| `ai/bridge-server.js` | ponte local para editar filtros por JSON (opcional) |

## Testado

- Edge 142 + Chrome 158 (headless, CDP): carga da extensão descompactada, scripts de página e de mundo isolado injetados.
- Emulação de clique em `www.skidrowreloaded.com/cyberpunk-2077-v2-51-p2p/`: sem a 1.0.13 abria a campanha; com a 1.0.13 o `div#dontfoid` é removido e o popunder não abre em nenhum clique.
- Outros sites não são afetados: os dois scripts só rodam em `*.skidrowreloaded.com`.