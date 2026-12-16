# FANYA — Personal AI Workspace & Apps

Plataforma pessoal que unifica **Chat Proativo**, **Memória Estruturada (OKF)**, **Conectores** e **Mini-Apps isolados**, com suporte tanto para **uso local** (arquivos Markdown/JSON em `workspace/`) quanto para **MVP em Nuvem** (Supabase Auth + Postgres com RLS + PWA instalável no celular).

---

## 1. Como executar localmente

**Pré-requisito:** Node.js 20 ou superior (recomendado Node 22/24/26).

```bash
# 1. Instalar dependências
npm install

# 2. Subir o servidor local
npm run dev
```

Abra **[http://localhost:3000](http://localhost:3000)** no navegador.

- **Configuração local de IA e conectores:** você pode preencher pelo próprio app (**Configurações** / **Conectores**) ou via `.env` (copie `.env.example` para `.env`).
- **Modo produção local (opcional):** `npm run build` seguido de `npm start`.

---

## 2. O que já está disponível no FANYA

- **Chat Proativo (Home) + Entrada por Voz:** converse com seu agente pessoal usando sua Memória, conectores e Apps; aceite ações sugeridas que executam em segundo plano sem travar o chat; no celular ou desktop compatível, use o botão de microfone (`pt-BR`) no campo de mensagem.
- **Minha Memória (`Importar`, `Conectores`, `Pesquisa Web`, `Privado`, `Mapa`, `Regras`, `Público`, `Sugestões`):**
  - **Importar:** arraste exports `.txt` do WhatsApp, `.json` do ChatGPT/Claude, `.pdf`, `.md`, `.csv` — ou cole qualquer **link público (`https://...`)** para importar direto da web (com proteção anti-SSRF).
  - **Conectores:** **Google Workspace** (Gmail, Agenda e Drive via OAuth 2.0 PKCE), **GitHub** (perfil, repositórios e READMEs) e **Servidores MCP** em 1 clique.
  - **Pesquisa Web:** Deep Research grounded no Google Search com deduplicação e disambiguação de identidade.
  - **Mapa:** grafo interativo por clusters com zoom nos conceitos, botões diretos de WhatsApp (`wa.me`) em contatos e chat rápido de recorte.
  - **Agente Público (`/u/@handle`):** ative sua página pública em **Público** para compartilhar apenas os conceitos aprovados e permitir que outras pessoas consultem seu agente público.
- **Meus Apps + Compartilhar & Fork (`/s/:slug`):** gere e edite mini-apps em sandbox isolado (`iframe` com CSP estrita), compartilhe por link e permita que outra pessoa clique em **Copiar para minha conta (Fork)** sem levar nenhum dado privado seu.
- **PWA instalável:** manifesto e service worker incluídos para adicionar o FANYA à tela inicial do celular.

---

## 3. Como colocar na Nuvem (acessar do celular e compartilhar)

O banco **Supabase (`fanya-mvp`, `sa-east-1`)** já está com as 11 tabelas e políticas RLS aplicadas. Falta apenas subir o repositório no GitHub e conectar em um host HTTPS.

### Comparativo simples de hospedagem (via GitHub)

| Opção | Custo inicial | Simplicidade | Observação para FANYA (Hono + SSE) |
|---|---|---|---|
| **Render** (`render.yaml` incluso) | **\$0/mês (Free)** ou \$7/mês Starter | Muito simples (conecta GitHub e lê `render.yaml`) | Ideal para testar de graça no celular; no plano Free hiberna após 15 min sem uso (~30s no 1º acesso). |
| **Railway** (`railway.json` incluso) | **\$5/mês** (plano Hobby com crédito incluído) | Muito simples (conecta GitHub e lê `Dockerfile` + `railway.json`) | Não hiberna, SSE/streams longos super estáveis desde o primeiro acesso. |

### Passo a passo de Deploy (Render ou Railway)

1. **Suba este repositório para um repositório no GitHub** (privado ou público).
2. **Crie o serviço no host escolhido:**
   - **Render:** *New -> Blueprint* (lê `render.yaml` automaticamente) ou *New -> Web Service* apontando para o repositório (Runtime: **Docker**).
   - **Railway:** *New Project -> Deploy from GitHub repo* (detecta `Dockerfile` e `railway.json` automaticamente).
3. **Configure as Variáveis de Ambiente no painel do host:**

   ```env
   NODE_ENV=production
   PORT=3000
   FANYA_STORAGE_MODE=supabase

   SUPABASE_URL=https://ugycgcycscvjepoaxxlv.supabase.co
   SUPABASE_PUBLISHABLE_KEY=<sua sb_publishable_...>

   # Chave central de IA (para você e convidados testarem sem colar chave; BYOK continua opcional por usuário)
   FANYA_PROVIDER=gemini
   FANYA_FAST_MODEL=gemini-4-hydrogen
   FANYA_BUILDER_MODEL=gemini-4-hydrogen
   GEMINI_API_KEY=<sua Gemini API key>

   # Conector Google Workspace (OAuth do aplicativo para Gmail/Agenda/Drive)
   GOOGLE_OAUTH_CLIENT_ID=<seu Client ID>
   GOOGLE_OAUTH_CLIENT_SECRET=<seu Client Secret>
   ```

4. **Atualize as URLs de Callback após receber o domínio HTTPS** (ex.: `https://fanya-mvp.onrender.com` ou `https://fanya.up.railway.app`):
   - **No Google Cloud Console** ([Clientes OAuth](https://console.cloud.google.com/auth/clients)): adicione em *URIs de redirecionamento autorizados*:
     - `https://<SEU-DOMINIO>/api/connectors/google/callback` *(para o conector Gmail/Agenda/Drive)*
     - `https://ugycgcycscvjepoaxxlv.supabase.co/auth/v1/callback` *(para o botão "Continuar com Google" do login)*
   - **No Supabase Dashboard** (`Authentication -> Providers -> Google` e `URL Configuration`):
     - Ative o provedor **Google** usando o mesmo `GOOGLE_OAUTH_CLIENT_ID` e `GOOGLE_OAUTH_CLIENT_SECRET`.
     - Em **Site URL**, coloque `https://<SEU-DOMINIO>`.
     - Em **Redirect URLs**, adicione `https://<SEU-DOMINIO>/**` e `http://localhost:3000/**`.

---

## 4. Estrutura local de referência (`workspace/`)

Quando `FANYA_STORAGE_MODE=local`, todos os dados ficam em arquivos legíveis dentro de `workspace/` (ignorado pelo Git):

```text
workspace/
├── personal/
│   ├── private/        # agent.md, okf/{perfil,rotinas,pessoas,projetos}, skills/
│   ├── public/         # okf/ público aprovado explicitamente (HITL)
│   └── .staging/       # entrevista, uploads, chat, pesquisa web, candidatos e perfil público
├── apps/<app-id>/      # active.json, draft/, proposal/, revisions/, share.json
└── instances/          # dados privados das instâncias dos apps (collections.json)
```

> Credenciais locais ficam separadas em `.env`, `.fanya.local.json` e `.fanya.connectors.local.json`, todos protegidos pelo `.gitignore`.
