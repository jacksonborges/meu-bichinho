/* Bichinho Peludo Virtual — service worker
   Cache apenas do app shell (index, manifest e ícones).
   Chamadas ao Supabase e qualquer outra origem nunca são cacheadas:
   os dados do bichinho sempre vêm da rede.
   Também cuida dos alertas push: toda mensagem push mostra uma
   notificação visível (som é o padrão do sistema; o modo silencioso
   e o não perturbe do celular continuam valendo). */
const CACHE_VERSION = 'v61';
const CACHE_NAME = `bichinho-peludo-${CACHE_VERSION}`;
const PUSH_BINDING_CACHE = 'bichinho-push-binding-v1';
const PUSH_BINDING_KEY = './push-binding.json';
const APP_SHELL_ASSETS = [
  './manifest.webmanifest',
  './icon-192.png',
  './icon-512.png',
  './icon-maskable-512.png',
  './apple-touch-icon.png'
];

/* v14 — correção da alternância antiga/nova entre aberturas.
   O GitHub Pages serve os arquivos com cache HTTP (max-age de
   minutos). Com cache.addAll()/fetch(request) no modo padrão, o
   service worker novo podia guardar o index.html ANTIGO vindo do
   cache HTTP dentro do cache novo, e a navegação "network-first"
   podia re-servir (e re-gravar no cache) a versão velha mesmo com
   internet. Resultado: sair/entrar alternava versão antiga e nova.
   Por isso todo fetch do app shell aqui usa cache: 'reload', que
   ignora o cache HTTP e busca direto da rede (atualizando-o). */
async function fetchFresh(url) {
  const response = await fetch(url, {
    cache: 'reload',
    credentials: 'same-origin'
  });
  if (!response || !response.ok) {
    throw new Error(`app-shell ${url}: ${response ? response.status : 'sem resposta'}`);
  }
  return response;
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    // Busca o index uma única vez, direto da rede, e guarda a MESMA
    // resposta em './' e './index.html' para as duas URLs nunca
    // divergirem de versão.
    const indexResponse = await fetchFresh('./index.html');
    await cache.put('./index.html', indexResponse.clone());
    await cache.put('./', indexResponse);
    await Promise.all(APP_SHELL_ASSETS.map(async (asset) => {
      const response = await fetchFresh(asset);
      await cache.put(asset, response);
    }));
    // v54: numa atualização, o worker novo ESPERA a pessoa tocar
    // em "Atualizar agora" (SKIP_WAITING). Assumir sozinho fazia
    // o banner aparecer com o jogo já atualizado e o clique
    // recarregar no meio da troca, desalinhando a tela. Na
    // primeira instalação (sem worker ativo) assume na hora.
    if (!self.registration.active) await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys
          .filter((key) => key.startsWith('bichinho-peludo-') && key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

async function savePushBinding(binding) {
  const cache = await caches.open(PUSH_BINDING_CACHE);
  if (!binding) {
    await cache.delete(PUSH_BINDING_KEY);
    return;
  }
  await cache.put(
    PUSH_BINDING_KEY,
    new Response(JSON.stringify(binding), {
      headers: { 'Content-Type': 'application/json' }
    })
  );
}

async function readPushBinding() {
  try {
    const cache = await caches.open(PUSH_BINDING_CACHE);
    const response = await cache.match(PUSH_BINDING_KEY);
    return response ? await response.json() : null;
  } catch (error) {
    return null;
  }
}

self.addEventListener('message', (event) => {
  if (!event.data) return;
  if (event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
  if (event.data.type === 'GET_VERSION') {
    // v54: a página pergunta a versão para só mostrar o aviso de
    // atualização quando o worker for mais novo que ela.
    const port = event.ports && event.ports[0];
    if (port) port.postMessage({ type: 'SW_VERSION', version: CACHE_VERSION });
  }
  if (event.data.type === 'PUSH_BINDING') {
    event.waitUntil(savePushBinding(event.data.binding || null));
  }
});

self.addEventListener('fetch', (event) => {
  const { request } = event;

  // Só GET da mesma origem. Supabase, fontes e CDNs passam direto
  // para a rede, sem cache — nada de dados do pet guardados aqui.
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  const isNavigation = request.mode === 'navigate' ||
    (request.headers.get('accept') || '').includes('text/html');

  if (isNavigation) {
    // Network-first de verdade: cache 'reload' ignora o cache HTTP
    // do GitHub Pages, então com internet a abertura sempre recebe
    // a versão publicada mais recente — nunca a antiga guardada no
    // aparelho. A resposta fresca substitui as duas chaves do
    // index ('./' e './index.html') antes de a página abrir.
    // Sem internet, abre a última versão guardada.
    event.respondWith((async () => {
      try {
        const response = await fetch(request.url, {
          cache: 'reload',
          credentials: 'same-origin',
          headers: { Accept: 'text/html,application/xhtml+xml' }
        });
        if (response && response.ok) {
          try {
            const cache = await caches.open(CACHE_NAME);
            await cache.put('./index.html', response.clone());
            await cache.put('./', response.clone());
          } catch (error) {
            // Sem conseguir guardar, a página fresca abre do mesmo jeito.
          }
        }
        return response;
      } catch (error) {
        const cache = await caches.open(CACHE_NAME);
        return (await cache.match('./index.html')) ||
               (await cache.match('./')) ||
               Response.error();
      }
    })());
    return;
  }

  // Ícones e manifest: stale-while-revalidate.
  const isAppShellAsset = /\.(png|webmanifest)$/i.test(url.pathname);
  if (!isAppShellAsset) return;

  event.respondWith(
    caches.open(CACHE_NAME).then(async (cache) => {
      const cached = await cache.match(request, { ignoreSearch: true });
      const network = fetch(request.url, {
        cache: 'no-cache',
        credentials: 'same-origin'
      })
        .then((response) => {
          if (response && response.ok) cache.put(request, response.clone());
          return response;
        })
        .catch(() => cached);
      return cached || network;
    })
  );
});

/* ---------- Alertas push ---------- */

function pushPayload(event) {
  const fallback = {
    title: '🚨 Seu bichinho precisa de você!',
    body: 'Ele está em estado crítico. Abra o jogo para cuidar dele agora. 💖',
    tag: 'bichinho-critico',
    url: './'
  };
  if (!event.data) return fallback;
  try {
    const data = event.data.json();
    return {
      title: String(data.title || fallback.title).slice(0, 120),
      body: String(data.body || fallback.body).slice(0, 240),
      tag: String(data.tag || fallback.tag).slice(0, 64),
      url: String(data.url || './')
    };
  } catch (error) {
    const text = event.data.text();
    return { ...fallback, body: text ? text.slice(0, 240) : fallback.body };
  }
}

self.addEventListener('push', (event) => {
  const payload = pushPayload(event);
  // Sempre uma notificação visível, com tag única para não empilhar.
  event.waitUntil(
    self.registration.showNotification(payload.title, {
      body: payload.body,
      icon: './icon-192.png',
      badge: './icon-192.png',
      tag: payload.tag,
      renotify: true,
      vibrate: [200, 100, 200],
      timestamp: Date.now(),
      data: { url: payload.url }
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = new URL(
    event.notification.data?.url || './',
    self.registration.scope
  );
  // Só abre o próprio jogo, nunca um endereço externo vindo no payload.
  if (targetUrl.origin !== self.location.origin) {
    targetUrl.href = self.registration.scope;
  }
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({
      type: 'window',
      includeUncontrolled: true
    });
    for (const client of windows) {
      const clientUrl = new URL(client.url);
      if (clientUrl.origin === self.location.origin && 'focus' in client) {
        if ('navigate' in client && clientUrl.href !== targetUrl.href) {
          try { await client.navigate(targetUrl.href); } catch (error) {}
        }
        return client.focus();
      }
    }
    return self.clients.openWindow(targetUrl.href);
  })());
});

async function callPushRpc(binding, functionName, payload) {
  const response = await fetch(
    `${String(binding.supabaseUrl).replace(/\/$/, '')}/rest/v1/rpc/${functionName}`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        apikey: binding.supabaseAnonKey
      },
      body: JSON.stringify(payload)
    }
  );
  if (!response.ok) throw new Error(`rpc_${response.status}`);
}

self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil((async () => {
    const oldSubscription = event.oldSubscription || null;
    let newSubscription = event.newSubscription || null;
    if (!newSubscription && oldSubscription?.options?.applicationServerKey) {
      newSubscription = await self.registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: oldSubscription.options.applicationServerKey
      });
    }
    if (!newSubscription) return;

    const binding = await readPushBinding();
    if (binding?.supabaseUrl && binding?.supabaseAnonKey && binding?.codigoAcesso) {
      const json = newSubscription.toJSON();
      await callPushRpc(binding, 'registrar_push_bichinho', {
        p_endpoint: newSubscription.endpoint,
        p_p256dh: json.keys?.p256dh || '',
        p_auth: json.keys?.auth || '',
        p_codigo_acesso: binding.codigoAcesso,
        p_nome_dono: binding.nomeDono || null,
        p_timezone: binding.timezone || 'America/Sao_Paulo'
      });
      if (oldSubscription && oldSubscription.endpoint !== newSubscription.endpoint) {
        await callPushRpc(binding, 'remover_push_bichinho', {
          p_endpoint: oldSubscription.endpoint
        }).catch(() => null);
      }
      await savePushBinding({ ...binding, endpoint: newSubscription.endpoint });
    }

    const windows = await self.clients.matchAll({
      type: 'window',
      includeUncontrolled: true
    });
    windows.forEach((client) => client.postMessage({
      type: 'PUSH_SUBSCRIPTION_CHANGED'
    }));
  })().catch(() => null));
});
