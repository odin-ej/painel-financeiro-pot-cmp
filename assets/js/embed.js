/**
 * embed.js — modo "embutido" do painel dentro da plataforma interna (Odin).
 *
 * A plataforma abre o painel num iframe com:
 *   ?embed=1&modo=consulta   aba "POT" (somente telas de consulta)
 *   ?embed=1&modo=gestao     aba "Gerenciar POT" (telas de gestão + consulta)
 *
 * Responsabilidades:
 *  1. Proteção contra clickjacking: se o painel estiver dentro de um iframe de
 *     uma origem fora de `PAINEL_CONFIG.embed.origensPermitidas`, nada é
 *     renderizado (falha fechada — sem origem identificável também bloqueia).
 *  2. Layout: no modo embed a navegação lateral some, porque as sub-abas
 *     passam a ser as da plataforma.
 *  3. Restrição de rotas: no modo consulta, rotas de gestão (#/gerenciar/…,
 *     #/configuracoes) são redirecionadas para #/pot.
 *  4. Sincronização: a cada troca de rota o painel avisa a plataforma
 *     (postMessage restrito à origem do pai) para ela marcar a sub-aba certa.
 *
 * SEGURANCA: os itens 3 e 4 só organizam a interface. Quem impede a escrita de
 * fato continua sendo a chave do Apps Script; quem impede o acesso à aba é o
 * controle de permissões da plataforma.
 *
 * Dependências: window.PAINEL_CONFIG (config.js). Deve ser carregado antes de app.js.
 */
window.Embed = (function () {
  'use strict';

  const CFG = window.PAINEL_CONFIG || {};
  const params = new URLSearchParams(location.search);

  /** Tipo da mensagem enviada ao pai; a plataforma valida este valor. */
  const MSG_ROTA = 'painel-pot:rota';

  let emIframe;
  try { emIframe = window.self !== window.top; } catch (_) { emIframe = true; } // acesso negado ao top = está emoldurado

  /**
   * Descobre a origem da página que contém o iframe.
   * `ancestorOrigins` (Chrome/Safari) é confiável; no Firefox cai no referrer,
   * que a plataforma envia com `referrerPolicy="strict-origin"`.
   * @returns {string|null} origem (ex.: "https://odin.empresajunior.org") ou null se desconhecida
   */
  function origemDoPai() {
    try {
      if (location.ancestorOrigins && location.ancestorOrigins.length) return location.ancestorOrigins[0];
      if (document.referrer) return new URL(document.referrer).origin;
    } catch (_) { /* referrer malformado: trata como desconhecido */ }
    return null;
  }

  /**
   * Verifica se uma origem está na lista de permitidas.
   * Curinga só vale para subdomínios em HTTPS ('https://*.dominio.org').
   * @param {string|null} origem
   * @returns {boolean}
   * @example origemPermitida('https://odin.empresajunior.org') // true com 'https://*.empresajunior.org'
   */
  function origemPermitida(origem) {
    if (!origem) return false;
    const lista = (CFG.embed && CFG.embed.origensPermitidas) || [];
    return lista.some((regra) => {
      if (regra === origem) return true;
      const m = /^https:\/\/\*\.(.+)$/.exec(regra);
      // O ponto antes do domínio evita que "malempresajunior.org" passe por "*.empresajunior.org"
      return !!m && origem.startsWith('https://') && origem.endsWith('.' + m[1]);
    });
  }

  const origemPai = emIframe ? origemDoPai() : null;
  const bloqueado = emIframe && !origemPermitida(origemPai);
  // Só entra no modo embed quando está de fato dentro da plataforma; aberto
  // direto no navegador com ?embed=1 o painel continua normal.
  const ativo = emIframe && !bloqueado && params.get('embed') === '1';
  const modo = ativo && params.get('modo') === 'gestao' ? 'gestao' : 'consulta';

  if (ativo) document.documentElement.classList.add('embed');

  /**
   * Substitui a página por um aviso quando o iframe vem de origem não autorizada.
   * Usa textContent (nunca innerHTML) para não refletir a origem como HTML.
   */
  function mostrarBloqueio() {
    const box = document.createElement('main');
    box.className = 'page';
    box.setAttribute('role', 'alert');
    const h = document.createElement('p');
    h.className = 'h2';
    h.textContent = 'Este painel não pode ser exibido aqui.';
    const p = document.createElement('p');
    p.textContent = 'O Painel Financeiro só pode ser incorporado pela plataforma interna da Empresa JR.';
    const a = document.createElement('a');
    a.className = 'btn btn-ghost';
    a.href = location.origin + location.pathname;
    a.target = '_blank';
    a.rel = 'noopener';
    a.textContent = 'Abrir o painel em uma nova aba';
    box.append(h, p, a);
    document.body.replaceChildren(box);
  }

  /**
   * Decide se a rota pode ser exibida no modo atual.
   * @param {string[]} parts - segmentos do hash (ex.: ['gerenciar', 'pot'])
   * @returns {string|null} hash para redirecionar, ou null se a rota é permitida
   */
  function redirecionarRota(parts) {
    if (!ativo || modo !== 'consulta') return null;
    const [a] = parts;
    if (a === 'gerenciar' || a === 'configuracoes') return '#/pot';
    return null;
  }

  /**
   * Avisa a plataforma qual rota está aberta. targetOrigin fixo na origem do
   * pai (já validada), nunca '*', para não vazar a rota para terceiros.
   */
  function notificarRota() {
    if (!ativo) return;
    try { window.parent.postMessage({ type: MSG_ROTA, hash: location.hash || '#/' }, origemPai); } catch (_) { /* pai fechado ou navegando */ }
  }

  /**
   * Respostas aceitas aos pedidos feitos com pedirPlataforma
   * ('painel-pot:cmps:resposta', 'painel-pot:ia:resposta').
   */
  const MSG_RESPOSTA = /^painel-pot:[a-z]+:resposta$/;
  /** Tempo padrão de espera por uma resposta, em ms (consultas simples à API). */
  const TEMPO_LIMITE_MS = 15000;
  /** Pedidos aguardando resposta: id → { resolve, timer }. */
  const pendentes = new Map();
  let seq = 0;

  if (ativo) {
    // SEGURANCA: só aceita respostas da janela pai e da origem já validada;
    // qualquer outra mensagem é ignorada.
    window.addEventListener('message', (ev) => {
      if (ev.source !== window.parent || ev.origin !== origemPai) return;
      const d = ev.data;
      if (!d || typeof d.type !== 'string' || !MSG_RESPOSTA.test(d.type) || typeof d.id !== 'string') return;
      const p = pendentes.get(d.id);
      if (!p) return;
      pendentes.delete(d.id);
      clearTimeout(p.timer);
      p.resolve(d);
    });
  }

  /**
   * Pede uma operação à plataforma (ex.: listar/publicar CMPs). O painel roda em
   * outra origem e não tem a sessão do usuário, então quem chama a API é a
   * página pai — que também confere a permissão de quem está logado.
   *
   * @param {string} tipo - tipo da mensagem (ex.: 'painel-pot:cmps:listar')
   * @param {object} [dados] - campos extras do pedido
   * @param {{tempoMs?: number}} [opcoes] - tempoMs: espera máxima (a IA leva até ~2 min)
   * @returns {Promise<{ok: boolean, erro?: string, [k: string]: any}>} nunca rejeita
   * @example const r = await Embed.pedirPlataforma('painel-pot:cmps:listar'); if (r.ok) r.cmps
   */
  function pedirPlataforma(tipo, dados, opcoes) {
    const tempo = (opcoes && opcoes.tempoMs) || TEMPO_LIMITE_MS;
    if (!ativo) return Promise.resolve({ ok: false, erro: 'O painel não está dentro da plataforma.' });
    const id = 'p' + Date.now().toString(36) + '-' + (++seq);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendentes.delete(id);
        resolve({ ok: false, erro: 'A plataforma não respondeu. Recarregue a página e tente de novo.' });
      }, tempo);
      pendentes.set(id, { resolve, timer });
      try {
        window.parent.postMessage(Object.assign({}, dados || {}, { type: tipo, id }), origemPai);
      } catch (_) {
        clearTimeout(timer);
        pendentes.delete(id);
        resolve({ ok: false, erro: 'Não foi possível falar com a plataforma.' });
      }
    });
  }

  return { ativo, bloqueado, modo, origemPermitida, mostrarBloqueio, redirecionarRota, notificarRota, pedirPlataforma };
})();
