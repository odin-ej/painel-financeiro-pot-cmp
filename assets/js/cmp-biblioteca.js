/**
 * cmp-biblioteca.js — Biblioteca de CMPs em slides (.pptx).
 *
 * As Cartas Mensais de Planejamento são feitas em PowerPoint e trazem
 * informação que não existe no POT: o porquê dos desvios (ex.: custos da FECS
 * jogados para outubro), dados de Vendas (ticket médio, CAC, faturamento),
 * receita por membro, decisões da diretoria. Esta biblioteca guarda o TEXTO
 * dessas CMPs para servir de base às análises geradas pela IA.
 *
 * Responsabilidades:
 *  - ler o .pptx no próprio navegador (o arquivo em si não é enviado);
 *  - separar os slides em visão geral, análise por centro e "dados" extras;
 *  - publicar o TEXTO na plataforma (Odin), que guarda no banco dela: quem
 *    publica é Gerenciar POT › Análises da CMP › Biblioteca; todos que acessam
 *    a aba POT leem em Carta Mensal (CMP) › CMPs publicadas;
 *  - aberto fora da plataforma, guardar só neste navegador (reserva);
 *  - entregar o contexto de um mês para o motor da IA (pages-ia.js).
 *
 * Como fala com a plataforma: o painel roda em outra origem (iframe) e não tem
 * a sessão do usuário, então pede listar/publicar/remover por postMessage
 * (Embed.pedirPlataforma) e a página da plataforma chama a API
 * /api/financial/pot-cmps com a sessão de quem está logado.
 *
 * SEGURANCA: o .pptx é um arquivo enviado pela pessoa, então é tratado como
 * dado não confiável — limites de tamanho (contra "zip bomb"), só os XML dos
 * slides são abertos, nada é executado e todo texto é escapado ao exibir.
 * Quem decide se a pessoa pode publicar é a plataforma (permissão de
 * Gerenciar POT), que também valida o conteúdo antes de gravar.
 *
 * Dependências: Fin (core.js), UI (ui.js), Embed (embed.js), Pages (pages.js).
 */
(function () {
  'use strict';

  const F = window.Fin;
  const U = window.UI;
  const E = window.Embed || { ativo: false };
  const P = window.Pages;
  const { pageHead, sectionHead, cmpTabs } = P._h;
  const esc = F.esc;
  const I = U.icon;

  /** Dentro da plataforma as CMPs são dela; fora, só deste navegador. */
  const naPlataforma = !!(E.ativo && E.pedirPlataforma);
  /** Tipos das mensagens — iguais a PAINEL_POT_MSG_CMPS na plataforma. */
  const MSG = { listar: 'painel-pot:cmps:listar', publicar: 'painel-pot:cmps:publicar', remover: 'painel-pot:cmps:remover' };

  const KEY = 'potcmp.cmps.v1';
  const MAX_ARQUIVO = 80 * 1024 * 1024; // 80 MB: CMPs com imagens passam de 5 MB; acima disso é suspeito
  const MAX_XML = 4 * 1024 * 1024; // 4 MB por slide descompactado (texto de slide real fica em KB)
  const MAX_TOTAL = 40 * 1024 * 1024; // 40 MB somando todos os slides descompactados
  const MAX_SLIDES = 200;

  /* ------------------------------------------------------------------ */
  /* Leitura do .pptx (ZIP + XML), sem bibliotecas externas              */
  /* ------------------------------------------------------------------ */

  /**
   * Lista as entradas do ZIP pelo diretório central (fim do arquivo).
   * @param {DataView} dv
   * @returns {Array<{nome:string, metodo:number, tamC:number, tamD:number, offset:number}>}
   * @throws {Error} quando o arquivo não é um ZIP (logo, não é .pptx)
   */
  function entradasZip(dv) {
    // Fim do diretório central: assinatura 0x06054b50 nos últimos 64 KB + 22 bytes
    let eocd = -1;
    for (let i = dv.byteLength - 22; i >= Math.max(0, dv.byteLength - 65557); i--) {
      if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('O arquivo não parece um .pptx (ZIP inválido).');
    const total = dv.getUint16(eocd + 10, true);
    let p = dv.getUint32(eocd + 16, true);
    const dec = new TextDecoder();
    const out = [];
    for (let k = 0; k < total; k++) {
      if (p + 46 > dv.byteLength || dv.getUint32(p, true) !== 0x02014b50) throw new Error('Diretório do .pptx corrompido.');
      const nomeLen = dv.getUint16(p + 28, true), extraLen = dv.getUint16(p + 30, true), comLen = dv.getUint16(p + 32, true);
      out.push({
        nome: dec.decode(new Uint8Array(dv.buffer, dv.byteOffset + p + 46, nomeLen)),
        metodo: dv.getUint16(p + 10, true),
        tamC: dv.getUint32(p + 20, true),
        tamD: dv.getUint32(p + 24, true),
        offset: dv.getUint32(p + 42, true),
      });
      p += 46 + nomeLen + extraLen + comLen;
    }
    return out;
  }

  /** Lê e descompacta uma entrada (método 0 = guardado, 8 = deflate). */
  async function lerEntrada(buf, dv, e) {
    if (e.tamD > MAX_XML) throw new Error(`Slide grande demais (${e.nome}).`);
    const h = e.offset;
    if (dv.getUint32(h, true) !== 0x04034b50) throw new Error('Entrada do .pptx corrompida.');
    const ini = h + 30 + dv.getUint16(h + 26, true) + dv.getUint16(h + 28, true);
    const dados = new Uint8Array(buf, ini, e.tamC);
    if (e.metodo === 0) return new TextDecoder().decode(dados);
    if (e.metodo !== 8) throw new Error('Compactação do .pptx não suportada.');
    if (typeof DecompressionStream === 'undefined') throw new Error('Este navegador não consegue abrir .pptx. Use Chrome, Edge ou Firefox atualizados.');
    // Lê em blocos e para se passar do limite — protege contra arquivos que "explodem" ao descompactar
    const leitor = new Blob([dados]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
    const partes = []; let n = 0;
    for (;;) {
      const { done, value } = await leitor.read();
      if (done) break;
      n += value.length;
      if (n > MAX_XML) { leitor.cancel(); throw new Error(`Slide grande demais (${e.nome}).`); }
      partes.push(value);
    }
    const tudo = new Uint8Array(n); let o = 0;
    partes.forEach((x) => { tudo.set(x, o); o += x.length; });
    return new TextDecoder().decode(tudo);
  }

  /**
   * Texto de um slide: um item por parágrafo (<a:p>), na ordem do XML.
   * NOTA: DOMParser em modo XML não executa nada nem busca recursos externos.
   */
  function textoSlide(xml) {
    const doc = new DOMParser().parseFromString(xml, 'application/xml');
    if (doc.getElementsByTagName('parsererror').length) return [];
    return [...doc.getElementsByTagName('a:p')]
      .map((p) => [...p.getElementsByTagName('a:t')].map((t) => t.textContent).join('').replace(/\s+/g, ' ').trim())
      .filter(Boolean);
  }

  /**
   * Abre um .pptx e devolve o texto de cada slide.
   * @param {File} arquivo
   * @returns {Promise<Array<{n:number, linhas:string[]}>>}
   * @throws {Error} mensagens em português para exibir à pessoa
   */
  async function lerPptx(arquivo) {
    if (!/\.pptx$/i.test(arquivo.name)) throw new Error('Envie um arquivo .pptx (PowerPoint). Se a CMP estiver no Google Slides, use Arquivo → Fazer download → .pptx.');
    if (arquivo.size > MAX_ARQUIVO) throw new Error('Arquivo grande demais (máximo 80 MB).');
    const buf = await arquivo.arrayBuffer();
    const dv = new DataView(buf);
    const slides = entradasZip(dv)
      .map((e) => ({ ...e, n: Number((e.nome.match(/^ppt\/slides\/slide(\d+)\.xml$/) || [])[1]) }))
      .filter((e) => e.n)
      .sort((a, b) => a.n - b.n);
    if (!slides.length) throw new Error('Nenhum slide encontrado no arquivo.');
    if (slides.length > MAX_SLIDES) throw new Error(`O arquivo tem mais de ${MAX_SLIDES} slides.`);
    if (slides.reduce((s, e) => s + e.tamD, 0) > MAX_TOTAL) throw new Error('Os slides somam texto demais para uma CMP.');
    const out = [];
    for (const e of slides) out.push({ n: e.n, linhas: textoSlide(await lerEntrada(buf, dv, e)) });
    return out;
  }

  /* ------------------------------------------------------------------ */
  /* Interpretação da CMP                                                */
  /* ------------------------------------------------------------------ */

  const MESES_RE = /\b(janeiro|fevereiro|mar[cç]o|abril|maio|junho|julho|agosto|setembro|outubro|novembro|dezembro)\b\s*(?:\/|de|-)?\s*(\d{4})?/i;

  /** Mês "AAAA-MM" citado no texto (ou no nome do arquivo); ano ausente = ano do último dado. */
  function mesDe(texto) {
    const m = String(texto || '').match(MESES_RE);
    if (!m) return null;
    const i = F.MESES.findIndex((x) => F.norm(x) === F.norm(m[1])) + 1;
    return i ? `${m[2] || F.lastMonth.slice(0, 4)}-${String(i).padStart(2, '0')}` : null;
  }

  /**
   * Centro de custo citado num título de slide. Aceita o nome do painel
   * ("Cultural"), o da planilha ("Pessoas") e "Operações"/"Mercado".
   */
  function centroDe(titulo) {
    const t = F.norm(titulo);
    const ALIAS = { mercado: 'vendas', operacoes: 'operacao', pessoas: 'cultural' };
    for (const [k, id] of Object.entries(ALIAS)) if (t.includes(k)) return id;
    const c = F.centers.find((x) => x.id !== 'sem-centro' && t.includes(F.norm(x.name)));
    return c ? c.id : null;
  }

  /**
   * Organiza os slides de uma CMP no formato usado pela IA.
   * Títulos esperados (padrão das CMPs da DOPER): "Visão Geral (Mês) - DOPER",
   * "Projetos - Análise", "Dados (Vendas)", "Considerações finais"…
   * Slides que só têm o título de um gráfico (imagem) ficam de fora.
   *
   * @param {Array<{n:number, linhas:string[]}>} slides
   * @param {string} nomeArquivo
   * `visoes` separa a visão do Diretor de Operações (slide "… - DOPER") e a do
   * Gerente Financeiro ("… - GERFIN"), com o nome tirado do slide de agradecimentos.
   * @returns {{mes:string|null, titulo:string, autores:string, geral:string[], visoes:Array<{papel:'diretor'|'gerente', nome:string, textos:string[]}>, centros:Object<string,string>, dados:Array<{centro:string|null, titulo:string, linhas:string[]}>, outros:string[], nSlides:number}}
   */
  function interpretarCmp(slides, nomeArquivo) {
    const capa = slides[0] ? slides[0].linhas : [];
    const autores = (capa.find((l) => /escrit[ao] por/i.test(l)) || '').replace(/^.*?por:?\s*/i, '');
    const res = { mes: mesDe(capa.join(' ')) || mesDe(nomeArquivo), titulo: capa[0] || nomeArquivo, autores, geral: [], visoes: [], centros: {}, dados: [], outros: [], nSlides: slides.length };
    // Nomes por cargo: o slide de agradecimentos traz "Nome | Diretor de Operações | Nome | Gerente Financeiro"
    const nomes = {};
    slides.forEach((s) => s.linhas.forEach((l, i) => {
      if (i === 0) return;
      if (/^diretor(a)? de opera/i.test(l) && !nomes.diretor) nomes.diretor = s.linhas[i - 1];
      if (/^gerente financeir/i.test(l) && !nomes.gerente) nomes.gerente = s.linhas[i - 1];
    }));
    slides.slice(1).forEach((s) => {
      const L = s.linhas;
      const corpo = L.filter((l) => l.length > 120); // parágrafos de análise; rótulos de gráfico são curtos
      const tudo = L.join(' ');
      // Título = primeira linha curta com palavra-chave (o corpo pode citar "análise" no meio)
      const titulo = L.find((l) => l.length <= 80 && /an[aá]lise|vis[aã]o geral|^dados|considera|panorama|distribui/i.test(l)) || L[0] || '';
      if (/vis[aã]o geral|considera[cç][oõ]es|distribui[cç][aã]o|panorama/i.test(titulo) && corpo.length) {
        res.geral.push(...corpo);
        // "Visão Geral (Mês) - DOPER" = visão do Diretor de Operações; "- GERFIN" = do Gerente Financeiro.
        // NOTA: os textos continuam também em `geral` (a IA e CMPs antigas usam só esse campo).
        const papel = /vis[aã]o geral/i.test(titulo) && (/doper|diretor/i.test(titulo) ? 'diretor' : /gerfin|gerente|financ/i.test(titulo) ? 'gerente' : null);
        if (papel) {
          const v = res.visoes.find((x) => x.papel === papel);
          if (v) v.textos.push(...corpo);
          else res.visoes.push({ papel, nome: nomes[papel] || '', textos: [...corpo] });
        }
      } else if (/an[aá]lise/i.test(titulo) && corpo.length) {
        const id = centroDe(titulo);
        if (id) res.centros[id] = [res.centros[id], ...corpo].filter(Boolean).join('\n\n');
        else res.outros.push(...corpo);
      } else if (/^dados/i.test(titulo)) {
        // Números que não estão no POT (Vendas, Operação…): guardados como estão no slide
        if (L.length > 1) res.dados.push({ centro: centroDe(tudo.slice(0, 80)), titulo, linhas: L.filter((l) => l !== titulo).slice(0, 30) });
      } else if (corpo.length && !/sum[aá]rio|agradecimento/i.test(tudo)) {
        res.outros.push(...corpo);
      }
    });
    // O slide de agradecimentos pode vir depois das visões: completa os nomes
    res.visoes.forEach((v) => { if (!v.nome) v.nome = nomes[v.papel] || ''; });
    return res;
  }

  /* ------------------------------------------------------------------ */
  /* Armazenamento                                                       */
  /* ------------------------------------------------------------------ */

  /** CMPs guardadas só neste navegador (painel aberto fora da plataforma). */
  function locais() {
    try { return (JSON.parse(localStorage.getItem(KEY) || '[]') || []).map((c) => ({ ...c, origem: 'local' })); } catch (e) { return []; }
  }
  function gravarLocais(lista) {
    try { localStorage.setItem(KEY, JSON.stringify(lista.map(({ origem, ...c }) => c))); } catch (e) { throw new Error('Sem espaço neste navegador para guardar mais CMPs. Remova alguma antiga.'); }
  }

  /**
   * CMPs publicadas na plataforma (banco da plataforma, via postMessage).
   * null = ainda não carregadas; [] = nenhuma publicada.
   */
  let publicadas = null;
  /** Erro da última tentativa de listar (exibido na tela), ou ''. */
  let erroLista = '';
  /** Momento da última listagem bem-sucedida (ms), para não pedir a cada redesenho. */
  let listadasEm = 0;
  /** Pedido de listagem em andamento (evita pedidos duplicados). */
  let listando = null;

  /** Data ISO da API → "dd/mm/aaaa". */
  const dataBr = (iso) => { const d = new Date(iso); return isNaN(d) ? '' : d.toLocaleDateString('pt-BR'); };

  /**
   * Converte o registro da API da plataforma (inglês, ver
   * src/lib/painel-pot-cmp.ts) para o formato usado nas telas e na IA.
   */
  function daPlataforma(r) {
    const c = (r && r.content) || {};
    return {
      mes: r.month, titulo: r.title, autores: r.authors || '', arquivo: r.fileName || '', link: r.slidesUrl || '',
      nSlides: c.nSlides || 0, geral: c.geral || [], visoes: c.visoes || [], centros: c.centros || {}, dados: c.dados || [], outros: c.outros || [],
      enviadaPor: r.publishedByName || '', enviadaEm: dataBr(r.updatedAt), origem: 'plataforma',
    };
  }

  /**
   * Busca as CMPs publicadas na plataforma e redesenha a tela se a lista mudou
   * e uma tela que usa CMPs está aberta. Fora da plataforma não faz nada.
   * @param {boolean} [forcar] - ignora o intervalo mínimo entre listagens
   * @returns {Promise<void>} nunca rejeita (o erro fica em `erroLista`)
   */
  function carregar(forcar) {
    if (!naPlataforma) return Promise.resolve();
    if (listando) return listando;
    // 30 s: as telas chamam isto ao abrir; evita um pedido por clique
    if (!forcar && publicadas && Date.now() - listadasEm < 30 * 1000) return Promise.resolve();
    listando = E.pedirPlataforma(MSG.listar).then((r) => {
      const antes = JSON.stringify(publicadas) + erroLista;
      if (r.ok && Array.isArray(r.cmps)) {
        publicadas = r.cmps.filter((x) => x && typeof x.month === 'string').map(daPlataforma);
        erroLista = ''; listadasEm = Date.now();
      } else {
        erroLista = r.erro || 'Não foi possível carregar as CMPs publicadas.';
        if (!publicadas) publicadas = [];
      }
      // Redesenha só telas que mostram CMPs, e nunca com um modal aberto (evita perder digitação)
      const h = location.hash;
      const usaCmp = /^#\/(gerenciar\/)?cmp(\/|$|\?)/.test(h);
      if (antes !== JSON.stringify(publicadas) + erroLista && usaCmp && !document.querySelector('.modal-wrap, #bib-previa') && window.App && window.App.render) window.App.render(true);
    }).finally(() => { listando = null; });
    return listando;
  }

  /**
   * Todas as CMPs, da mais recente para a mais antiga. Na plataforma: as
   * publicadas (todos veem); fora dela: as guardadas só neste navegador.
   */
  function todas() {
    const lista = naPlataforma ? (publicadas || []) : locais();
    return [...lista].sort((a, b) => String(b.mes).localeCompare(String(a.mes)));
  }

  /** Pedido de publicação no formato da API da plataforma. */
  function paraPlataforma(cmp) {
    return {
      month: cmp.mes, title: cmp.titulo || '', authors: cmp.autores || '', fileName: cmp.arquivo || '', slidesUrl: cmp.link || '',
      content: { nSlides: cmp.nSlides || 0, geral: cmp.geral || [], visoes: cmp.visoes || [], centros: cmp.centros || {}, dados: cmp.dados || [], outros: cmp.outros || [] },
    };
  }

  /**
   * Publica (ou substitui) a CMP de um mês. Dentro da plataforma vai para o
   * banco dela e todos veem em "CMPs publicadas"; fora dela fica só neste navegador.
   * @returns {Promise<'plataforma'|'local'>}
   * @throws {Error} recusa da plataforma (permissão, validação) ou falta de espaço local
   */
  async function salvar(cmp) {
    if (naPlataforma) {
      const r = await E.pedirPlataforma(MSG.publicar, { cmp: paraPlataforma(cmp) });
      if (!r.ok) throw new Error(r.erro || 'A plataforma recusou a publicação.');
      await carregar(true);
      return 'plataforma';
    }
    gravarLocais([...locais().filter((x) => x.mes !== cmp.mes), cmp]);
    return 'local';
  }

  /** Remove a CMP de um mês (da plataforma, ou deste navegador fora dela). */
  async function remover(mes) {
    if (naPlataforma) {
      const r = await E.pedirPlataforma(MSG.remover, { month: mes });
      if (!r.ok) throw new Error(r.erro || 'A plataforma recusou a remoção.');
      await carregar(true);
      return;
    }
    gravarLocais(locais().filter((x) => x.mes !== mes));
  }

  /** CMP de um mês ("AAAA-MM") ou null. */
  const porMes = (mes) => todas().find((x) => x.mes === mes) || null;

  /** Primeiro trecho de um texto (até ~n caracteres, cortando em fim de frase). */
  function trecho(txt, n = 320) {
    const t = String(txt || '').replace(/\s+/g, ' ').trim();
    if (t.length <= n) return t;
    const corte = t.slice(0, n);
    const fim = Math.max(corte.lastIndexOf('. '), corte.lastIndexOf('; '));
    return `${corte.slice(0, fim > n * 0.5 ? fim + 1 : n).trim()}…`;
  }

  /**
   * Contexto para a IA: CMPs dos meses pedidos e do mês anterior ao primeiro
   * (continuidade: "em agosto dissemos que…").
   * @param {string[]} meses - "AAAA-MM"
   * @returns {Array<{mes:string, cmp:Object, anterior:boolean}>}
   */
  function contexto(meses) {
    if (!meses.length) return [];
    const ord = [...new Set(meses)].sort();
    const [y, m] = ord[0].split('-').map(Number);
    const ant = m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
    return [ant, ...ord].map((mes) => ({ mes, cmp: porMes(mes), anterior: mes === ant && !ord.includes(ant) })).filter((x) => x.cmp);
  }

  /* ------------------------------------------------------------------ */
  /* Telas: #/gerenciar/cmp/biblioteca (envio) e #/cmp/biblioteca (leitura) */
  /* ------------------------------------------------------------------ */

  /** Link dos slides aceito: só Google Drive/Slides/Docs (mesma regra da API da plataforma). */
  // Google Slides/Drive/Docs e Canva (canva.com, www.canva.com, encurtador canva.link)
  const LINK_RE = /^https:\/\/((docs|drive)\.google\.com|(www\.)?canva\.com|canva\.link)\//;

  /**
   * Cartão de uma CMP.
   * @param {Object} c
   * @param {{previa?:boolean, gestao?:boolean}} [o]
   *   previa = recém-lida (ainda não salva: mostra o texto extraído para conferir);
   *   gestao = mostra remover e situação. Publicadas ganham "Ler a carta".
   */
  function cartao(c, o = {}) {
    const centros = Object.keys(c.centros || {});
    const geral = c.geral || [], dados = c.dados || [], outros = c.outros || [];
    const nome = (id) => esc(F.centerById[id] ? F.centerById[id].name : id);
    const origem = c.origem === 'local'
      ? '<span class="chip chip-warn" title="Só quem enviou vê esta CMP">Só neste navegador</span>'
      : '<span class="chip chip-ok">Publicada</span>';
    return `<article class="panel bib-card"${o.previa ? ' id="bib-previa"' : ` id="cmp-${esc(c.mes)}"`}>
      <div class="bib-card-head">
        <div><span class="label">${o.previa ? 'Lida agora · confira antes de salvar' : `Enviada em ${esc(c.enviadaEm || '—')}${c.enviadaPor ? ` por ${esc(c.enviadaPor)}` : ''}`}</span>
          <h3 class="h3">${c.mes ? `CMP de ${esc(F.monthLabel(c.mes))}` : 'Mês não identificado'}</h3>
          <p class="body-sm">${c.nSlides || '?'} slides${c.autores ? ` · ${esc(c.autores)}` : ''}</p></div>
        <div class="bib-card-acoes">
          ${c.link && LINK_RE.test(c.link) ? `<a class="btn btn-ghost btn-sm" href="${esc(c.link)}" target="_blank" rel="noopener noreferrer">${I('external')} Abrir slides</a>` : ''}
          ${o.gestao && !o.previa ? `<button type="button" class="icon-btn" data-remover="${esc(c.mes)}" aria-label="Remover CMP de ${esc(F.monthLabel(c.mes))}">${I('trash')}</button>` : ''}
        </div>
      </div>
      <div class="bib-chips">
        ${o.gestao && !o.previa ? origem : ''}
        <span class="chip${geral.length ? '' : ' chip-warn'}">Visão geral${geral.length ? '' : ': não encontrada'}</span>
        ${centros.map((id) => `<span class="chip">${nome(id)}</span>`).join('')}
        ${dados.length ? `<span class="chip chip-info">${dados.length} ${dados.length === 1 ? 'slide' : 'slides'} de dados fora do POT</span>` : ''}
      </div>
      ${o.previa ? '' : `<a class="btn btn-ghost btn-sm bib-ler" href="${rotaCarta(c.mes)}">${I('book')} Ler a carta <span class="arr">→</span></a>`}
      ${!o.previa ? '' : `<details class="bib-det"><summary class="btn btn-quiet btn-sm">Ver o texto extraído</summary>
        ${geral.length ? `<h4 class="label">Visão geral</h4>${geral.map((x) => `<p>${esc(x)}</p>`).join('')}` : ''}
        ${centros.map((id) => `<h4 class="label">${nome(id)}</h4>${String(c.centros[id]).split('\n\n').map((x) => `<p>${esc(x)}</p>`).join('')}`).join('')}
        ${dados.map((d) => `<h4 class="label">${esc(d.titulo)}</h4><p class="bib-dados">${(d.linhas || []).map(esc).join(' · ')}</p>`).join('')}
        ${outros.length ? `<h4 class="label">Outros trechos</h4>${outros.map((x) => `<p>${esc(x)}</p>`).join('')}` : ''}
      </details>`}
    </article>`;
  }

  /** Endereço da tela de leitura de uma CMP (mantém o usuário na área em que está). */
  function rotaCarta(mes) {
    return `${P._h.gestao() ? '#/gerenciar/cmp/biblioteca' : '#/cmp/biblioteca'}/${encodeURIComponent(mes)}`;
  }

  /**
   * Um item dos slides de "Dados" parece um número? (R$ 2.088,77 · (+82,03%) · 31 · 45%)
   * Usado só para estilo: números ganham destaque, rótulos e notas ficam em texto.
   */
  const ehValor = (t) => /^\(?\s*[+\-−]?\s*(R\$\s*)?\d[\d.,]*\s*%?\s*\)?$/.test(String(t).trim());

  /**
   * Dados de um slide "Dados (…)" na ordem em que aparecem no slide.
   * NOTA: os slides não têm estrutura fixa (às vezes o valor vem antes do
   * rótulo, a variação vem solta), então não tentamos parear rótulo e valor:
   * cada item é mostrado como está, com números destacados.
   * @param {{centro:string|null, titulo:string, linhas:string[]}} d
   * @returns {string} HTML (todo texto escapado)
   */
  function blocoDados(d) {
    // "(Operação)" sozinho é só o complemento do título do slide
    const linhas = (d.linhas || []).filter((l) => !/^\(\s*[^()\d]{2,30}\s*\)$/.test(l));
    return `<div class="cmpp-dados">${linhas.map((l) => ehValor(l)
      ? `<span class="cmpp-v num${/^\(?\s*[-−]/.test(l) ? ' tone-over' : ''}">${esc(l)}</span>`
      : l.length > 70 ? `<span class="cmpp-nota">${esc(l)}</span>` : `<span class="cmpp-l">${esc(l)}</span>`).join('')}</div>`;
  }

  /**
   * Leitura de uma CMP publicada no formato da "Carta do período": resumo do
   * mês com os números do POT, a visão geral escrita na CMP, cada área com
   * seus números e a análise da CMP, e os dados apresentados nos slides.
   *
   * Rotas: #/cmp/biblioteca/AAAA-MM (POT) e #/gerenciar/cmp/biblioteca/AAAA-MM.
   * Os números vêm do POT (mesmos cálculos da Carta do período); os textos e
   * os "dados fora do POT" vêm da CMP publicada.
   *
   * @param {Object} ctx - contexto do app
   * @param {string} mes - "AAAA-MM"
   * @returns {{title:string, crumbs:Array, html:string, mount:Function}}
   */
  function cmpPublicadaPage(ctx, mes) {
    carregar(); // atualiza em segundo plano; a tela redesenha quando a lista chega
    const g = P._h.gestao();
    const voltar = g ? '#/gerenciar/cmp/biblioteca' : '#/cmp/biblioteca';
    const crumbs = g
      ? [['Gerenciar POT', '#/gerenciar/pot'], ['Biblioteca de CMPs', voltar], [/^\d{4}-\d{2}$/.test(mes) ? F.monthLabel(mes) : 'CMP']]
      : [['Carta de Planejamento', '#/cmp'], ['CMPs publicadas', voltar], [/^\d{4}-\d{2}$/.test(mes) ? F.monthLabel(mes) : 'CMP']];
    const c = /^\d{4}-\d{2}$/.test(mes) ? porMes(mes) : null;
    if (!c) {
      const carregando = naPlataforma && publicadas === null;
      return {
        title: 'CMP publicada', crumbs,
        html: `${cmpTabs('biblioteca')}<div class="empty">${carregando ? 'Carregando a CMP…' : `Não há CMP publicada para este mês. <a href="${voltar}" class="text-cloud" style="text-decoration:underline">Ver as CMPs publicadas</a>`}</div>`,
      };
    }

    // Números do POT do mês da CMP (só quando o mês tem dados na planilha)
    const p = F.customPeriod([mes]);
    const temDados = F.dataMonths.includes(mes);
    const a = temDados ? F.aggregate(p) : null;
    const t = a && a.total;
    const income = temDados ? P._h.incomeForPeriod(p) : null;
    const result = income === null || !t ? null : income - t.realized;
    const nomeMes = F.MESES[Number(mes.slice(5)) - 1];
    const geral = c.geral || [];
    const dados = c.dados || [];
    const dadosDe = (id) => dados.filter((d) => d.centro === id);
    const resumo = `
      <section aria-labelledby="cmpp-resumo">
        ${sectionHead('Resumo do mês', `<span id="cmpp-resumo">Visão geral de ${esc(nomeMes)}</span>`)}
        ${t ? `<div class="cmp-summary">
            <div class="cell"><span class="label">Orçado</span><div class="value num">${U.moneyDisplay(t.planned)}</div></div>
            <div class="cell"><span class="label">Realizado</span><div class="value num">${U.moneyDisplay(t.realized)}</div></div>
            <div class="cell"><span class="label">Diferença</span><div class="value num">${U.moneyDisplay(Math.abs(t.devAbs))}</div></div>
            <div class="cell"><span class="label">Execução</span><div class="value num">${F.pct(t.pct)}</div></div>
            <div class="cell"><span class="label">Entradas</span><div class="value num">${income === null ? '—' : U.moneyDisplay(income)}</div></div>
            <div class="cell"><span class="label">Resultado mensal</span><div class="value num ${result !== null && result < 0 ? 'tone-over' : ''}">${result === null ? '—' : esc(F.signedMoney(result))}</div></div>
          </div>` : `<div class="panel"><p class="body-sm text-fog">Este mês ainda não tem números no POT; abaixo está o texto da CMP.</p></div>`}
      </section>`;

    // Visão do Diretor de Operações e do Gerente Financeiro lado a lado; o restante
    // da visão geral (distribuição dos gastos, considerações) vem logo abaixo.
    // CMPs publicadas antes da separação não têm `visoes`: mostram só a visão geral.
    const CARGO = { diretor: 'Diretor de Operações', gerente: 'Gerente Financeiro' };
    const visoes = (c.visoes || []).filter((v) => CARGO[v.papel] && (v.textos || []).length)
      .sort((x, y) => (x.papel === 'diretor' ? -1 : 1) - (y.papel === 'diretor' ? -1 : 1));
    const jaNasVisoes = new Set(visoes.flatMap((v) => v.textos));
    const resto = geral.filter((x) => !jaNasVisoes.has(x));
    const visao = visoes.length || resto.length ? `
      <section class="section" aria-labelledby="cmpp-geral">
        ${sectionHead('Visão geral', '<span id="cmpp-geral">Como a diretoria leu o mês</span>')}
        ${visoes.length ? `<div class="cmpp-visoes">${visoes.map((v) => `
          <article class="panel cmpp-visao">
            <span class="label label-strong">Visão do ${CARGO[v.papel]}</span>
            ${v.nome ? `<p class="h3 cmpp-quem">${esc(v.nome)}</p>` : ''}
            <div class="cmpp-texto">${v.textos.map((x) => `<p>${esc(x)}</p>`).join('')}</div>
          </article>`).join('')}</div>` : ''}
        ${resto.length ? `<div class="panel cmpp-texto"${visoes.length ? ' style="margin-top:var(--s16)"' : ''}>${resto.map((x) => `<p>${esc(x)}</p>`).join('')}</div>` : ''}
      </section>` : '';

    const grafico = a ? `
      <section class="section">
        <div class="panel">
          <div class="panel-head"><div><span class="label">Planejado × Realizado · ${esc(F.monthLabel(mes))}</span><h2 class="h2" style="margin-top:8px">Performance financeira das áreas</h2></div>
            <div class="legend"><span><i style="background:var(--steel)"></i>Planejado</span><span><i style="background:var(--brand-blue)"></i>Realizado</span></div></div>
          ${U.barsChart(Object.values(a.byCenter).sort((x, y) => x.order - y.order))}
        </div>
      </section>` : '';

    // Áreas: números do POT à esquerda (como na Carta do período) e o texto da CMP à direita
    const areas = F.centers.filter((ce) => ce.id !== 'sem-centro' && ((c.centros || {})[ce.id] || dadosDe(ce.id).length || (a && a.byCenter[ce.id] && (a.byCenter[ce.id].planned || a.byCenter[ce.id].realized)))).map((ce) => {
      const n = a && a.byCenter[ce.id];
      const top = n ? F.topCategories(p, ce.id, 3) : [];
      const texto = (c.centros || {})[ce.id];
      return `<article class="area" id="area-${esc(ce.id)}">
        <div>
          ${n ? `<span class="label">${n.categories.filter((x) => x.planned || x.realized).length} categorias com movimento</span>
          <h3 class="area-name" style="margin-top:10px"><a href="#/centros/${esc(ce.id)}">${esc(ce.name)}</a></h3>
          <div class="area-pct"><span class="display num">${U.pctDisplay(n.pct)}</span>${U.badge(n)}</div>
          ${U.bar(n, { size: 'lg' })}
          <div class="area-vals">
            <div><span class="label">Planejado</span><div class="v">${F.money(n.planned)}</div></div>
            <div><span class="label">Realizado</span><div class="v">${F.money(n.realized)}</div></div>
            <div><span class="label">${n.available >= 0 ? 'Saldo' : 'Excedente'}</span><div class="v">${F.money(Math.abs(n.available))}</div></div>
          </div>
          <div class="topcats">
            <span class="label label-strong" style="display:block;margin-bottom:6px">Principais categorias</span>
            ${top.length ? top.map((x) => `<div class="topcat" role="button" tabindex="0" data-opencat="${esc(x.id)}"><span class="nm">${esc(x.name)}</span><span class="delta ${x.devPct !== null && x.devPct > 0 ? 'tone-over' : 'text-fog'}">${x.devPct === null ? 'Não orçado' : esc(F.signedPct(x.devPct))}</span><span class="r">${F.money(x.realized)}</span></div>`).join('') : '<p class="text-fog body-sm">Sem gastos no mês.</p>'}
          </div>` : `<h3 class="area-name">${esc(ce.name)}</h3><p class="body-sm text-fog" style="margin-top:8px">Sem números do POT para este mês.</p>`}
        </div>
        <div class="analysis">
          <div class="analysis-meta"><span class="label label-strong">Análise da CMP</span>
            <span class="label source-dot manual">Apresentada pela diretoria</span></div>
          ${texto ? String(texto).split('\n\n').map((x) => `<p class="analysis-text">${esc(x)}</p>`).join('') : '<p class="analysis-text draft">A CMP não traz análise escrita para esta área.</p>'}
          ${dadosDe(ce.id).map((d) => `<div class="cmpp-dados-box"><span class="label label-strong">${esc(/^dados$/i.test(d.titulo.trim()) ? `Dados (${ce.name})` : d.titulo)} · dados apresentados</span>${blocoDados(d)}</div>`).join('')}
        </div>
      </article>`;
    }).join('');

    // Slides de dados sem centro identificado. NOTA: "outros trechos" (texto fora
    // do padrão da CMP, ex.: introdução) não aparecem nesta tela, por decisão da
    // Gerência Financeira; continuam guardados e disponíveis para a IA.
    const soltos = dados.filter((d) => !d.centro || !F.centerById[d.centro]);
    const extras = soltos.length ? `<section class="section" aria-labelledby="cmpp-dados">
        ${sectionHead('Dados apresentados', '<span id="cmpp-dados">Números da CMP que não estão no POT</span>')}
        ${soltos.map((d) => `<div class="panel cmpp-dados-box"><span class="label label-strong">${esc(d.titulo)}</span>${blocoDados(d)}</div>`).join('')}
      </section>` : '';

    const acoes = `${c.link && LINK_RE.test(c.link) ? `<a class="btn btn-ghost" href="${esc(c.link)}" target="_blank" rel="noopener noreferrer">${I('external')} Abrir slides</a>` : ''}
      <a class="btn btn-quiet" href="${voltar}">← Todas as CMPs</a>`;
    const html = `
      ${cmpTabs('biblioteca')}
      ${pageHead(`CMPs publicadas / ${esc(F.monthLabel(mes))}`, 'Carta Mensal de Planejamento',
        `${esc(F.monthLabel(mes))} — como apresentada pela Diretoria de Operações${c.autores ? ` · ${esc(c.autores)}` : ''}. ${c.nSlides || '?'} slides${c.enviadaEm ? ` · publicada em ${esc(c.enviadaEm)}` : ''}.`,
        `<span class="chip chip-ok">Publicada</span>${acoes}`)}
      ${resumo}${visao}${grafico}
      ${areas ? `<section class="section" aria-labelledby="cmpp-areas">
        ${sectionHead('Performance das áreas', '<span id="cmpp-areas">Números do POT e a análise da CMP</span>', dados.length ? `<span class="label">${dados.length} ${dados.length === 1 ? 'slide' : 'slides'} de dados fora do POT</span>` : '')}
        ${areas}
      </section>` : ''}
      ${extras}`;

    return {
      title: `CMP de ${F.monthLabel(mes)}`, crumbs, html,
      mount(view) {
        const abrir = (el) => P._h.openCategory(el.dataset.opencat, p);
        view.addEventListener('click', (e) => { const oc = e.target.closest('[data-opencat]'); if (oc) abrir(oc); });
        view.addEventListener('keydown', (e) => {
          const oc = e.target.closest('[data-opencat]');
          if (oc && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); abrir(oc); }
        });
      },
    };
  }

  /** Lista de cartões, ou estado de carregamento/erro/vazio. */
  function grade(lista, o, vazioMsg) {
    const aviso = erroLista ? `<p class="body-sm tone-over" style="margin-bottom:var(--s12)">${esc(erroLista)}</p>` : '';
    if (naPlataforma && publicadas === null) return '<div class="empty">Carregando as CMPs publicadas…</div>';
    return `${aviso}<div class="bib-grid">${lista.map((c) => cartao(c, o)).join('') || `<div class="empty">${vazioMsg}</div>`}</div>`;
  }

  /**
   * Gestão: envio de .pptx, prévia do que foi entendido e lista com remoção.
   * @param {Object} ctx
   */
  function bibliotecaPage(ctx) {
    carregar(); // atualiza em segundo plano; a tela redesenha se algo mudou
    const lista = todas();
    const compartilha = naPlataforma;
    const anos = [...new Set(F.dataMonths.map((m) => m.slice(0, 4)))];
    const mesesOpc = anos.flatMap((y) => F.MESES.map((_, i) => `${y}-${String(i + 1).padStart(2, '0')}`)).reverse();
    const html = `
      ${cmpTabs('biblioteca')}
      ${pageHead('Análises da CMP / Biblioteca', 'Biblioteca de CMPs', 'Publique as Cartas Mensais feitas em slides. Elas aparecem para todos na aba POT, em “CMPs publicadas”, e viram base para a IA: o motivo dos desvios, dados de vendas e decisões que não aparecem no POT.')}
      ${compartilha ? '' : `<div class="panel notice" style="margin-bottom:var(--s24)"><span class="label tone-warn">Fora da plataforma</span><p class="body-sm" style="margin-top:8px;max-width:720px">Para publicar uma CMP para todos, abra o painel pela plataforma, em Gerenciar POT. Aberto direto no navegador, a CMP fica só neste navegador.</p></div>`}
      <section aria-labelledby="bib-envio">
        <label class="bib-drop" id="bib-drop" for="bib-arquivo">
          <input type="file" id="bib-arquivo" accept=".pptx,application/vnd.openxmlformats-officedocument.presentationml.presentation" class="sr-only">
          <span class="bib-drop-ic">${I('upload')}</span>
          <span><b id="bib-envio">Arraste a CMP (.pptx) aqui ou clique para escolher</b>
          <span class="body-sm">O arquivo é lido neste navegador; só o texto é publicado. Do Google Slides: Arquivo → Fazer download → Microsoft PowerPoint.</span></span>
        </label>
        <p class="body-sm" id="bib-msg" role="status"></p>
        <div id="bib-previa-box"></div>
      </section>
      <section class="section" aria-labelledby="bib-lista">
        ${sectionHead('Publicadas', `<span id="bib-lista">${lista.length ? `${lista.length} ${lista.length === 1 ? 'CMP' : 'CMPs'}` : 'Nenhuma CMP ainda'}</span>`)}
        ${grade(lista, { gestao: true }, 'As CMPs publicadas aparecem aqui e na aba POT, em “CMPs publicadas”. A IA usa a do mês pedido e a do mês anterior.')}
      </section>`;

    return {
      title: 'Biblioteca de CMPs', crumbs: [['Gerenciar POT', '#/gerenciar/pot'], ['Análises da CMP', '#/gerenciar/cmp'], ['Biblioteca']], html,
      mount(view) {
        const msg = view.querySelector('#bib-msg');
        const box = view.querySelector('#bib-previa-box');
        const drop = view.querySelector('#bib-drop');

        /** Lê o arquivo, mostra o que foi entendido e pede o mês (e o link dos slides). */
        const processar = async (arquivo) => {
          if (!arquivo) return;
          box.innerHTML = '';
          msg.innerHTML = `<span class="text-cloud">Lendo ${esc(arquivo.name)}…</span>`;
          let cmp;
          try {
            const slides = await lerPptx(arquivo);
            cmp = { ...interpretarCmp(slides, arquivo.name), arquivo: arquivo.name };
          } catch (e) { msg.innerHTML = `<span class="tone-over">${esc(e.message)}</span>`; return; }
          const achou = Object.keys(cmp.centros).length + cmp.geral.length;
          msg.innerHTML = achou ? '' : '<span class="tone-warn">Não encontrei análises no formato da CMP (títulos como “Projetos - Análise”). O texto foi guardado em “Outros trechos”.</span>';
          box.innerHTML = `${cartao(cmp, { previa: true, gestao: true })}
            <div class="bib-salvar">
              ${U.select('bib-mes', mesesOpc.map((m) => ({ value: m, label: F.monthLabel(m) })), cmp.mes || F.lastMonth, { label: 'Mês desta CMP' })}
              <label class="bib-link"><span class="label">Link dos slides (opcional)</span><input class="input" id="bib-link" placeholder="Link do Google Slides ou do Canva" autocomplete="off" spellcheck="false"></label>
              <button type="button" class="btn btn-primary" id="bib-ok">${I('check')} ${compartilha ? 'Publicar para todos' : 'Salvar neste navegador'}</button>
              <button type="button" class="btn btn-quiet" id="bib-cancelar">Cancelar</button>
            </div>`;
          box.querySelector('#bib-cancelar').addEventListener('click', () => { box.innerHTML = ''; });
          const ok = box.querySelector('#bib-ok');
          ok.addEventListener('click', async () => {
            cmp.mes = box.querySelector('#bib-mes').value;
            const link = box.querySelector('#bib-link').value.trim();
            if (link && !LINK_RE.test(link)) { msg.innerHTML = '<span class="tone-over">O link precisa ser do Google Slides, Google Drive ou Canva (https://docs.google.com/…, https://drive.google.com/… ou https://www.canva.com/…).</span>'; return; }
            cmp.link = link;
            if (porMes(cmp.mes) && !(await U.confirm({ title: `Substituir a CMP de ${F.monthLabel(cmp.mes)}?`, message: 'Já existe uma CMP para esse mês. Ela será trocada por esta para todos.', confirmLabel: 'Substituir' }))) return;
            cmp.enviadaEm = new Date().toLocaleDateString('pt-BR');
            ok.disabled = true; ok.textContent = compartilha ? 'Publicando…' : 'Salvando…';
            try {
              const onde = await salvar(cmp);
              U.toast(onde === 'plataforma' ? `CMP de ${F.monthLabel(cmp.mes)} publicada para todos.` : `CMP de ${F.monthLabel(cmp.mes)} guardada neste navegador.`);
              ctx.render(true);
            } catch (e) {
              ok.disabled = false; ok.innerHTML = `${I('check')} Tentar de novo`;
              msg.innerHTML = `<span class="tone-over">${esc(e.message)}</span>`;
            }
          });
        };

        view.querySelector('#bib-arquivo').addEventListener('change', (e) => { processar(e.target.files[0]); e.target.value = ''; });
        ['dragenter', 'dragover'].forEach((t) => drop.addEventListener(t, (e) => { e.preventDefault(); drop.classList.add('is-over'); }));
        ['dragleave', 'drop'].forEach((t) => drop.addEventListener(t, () => drop.classList.remove('is-over')));
        drop.addEventListener('drop', (e) => { e.preventDefault(); processar(e.dataTransfer.files[0]); });
        view.addEventListener('click', async (e) => {
          const r = e.target.closest('[data-remover]');
          if (!r) return;
          const mes = r.dataset.remover;
          if (!(await U.confirm({ title: `Remover a CMP de ${F.monthLabel(mes)}?`, message: 'Ela some de “CMPs publicadas” para todos e deixa de ser usada pela IA. O arquivo original não é afetado.', confirmLabel: 'Remover', danger: true }))) return;
          try { await remover(mes); } catch (ex) { U.toast(ex.message); return; }
          U.toast(`CMP de ${F.monthLabel(mes)} removida.`);
          ctx.render(true);
        });
      },
    };
  }

  /**
   * Consulta (aba POT): lista das CMPs publicadas; "Ler a carta" abre a tela
   * completa (#/cmp/biblioteca/AAAA-MM). Links antigos com `?mes=AAAA-MM`
   * são levados direto para essa tela.
   * @param {Object} ctx
   * @param {{mes?:string}} [query]
   */
  function cmpsLeituraPage(ctx, query = {}) {
    if (query.mes && /^\d{4}-\d{2}$/.test(query.mes)) {
      location.replace(rotaCarta(query.mes));
      return { title: 'CMPs publicadas', crumbs: [['CMPs publicadas']], html: '' };
    }
    carregar(); // atualiza em segundo plano; a tela redesenha se algo mudou
    // Na plataforma só existem publicadas; fora dela, as locais aparecem só para quem as guardou
    const lista = todas();
    const html = `
      ${cmpTabs('biblioteca')}
      ${pageHead('Carta de Planejamento / CMPs', 'CMPs publicadas', 'As Cartas Mensais de Planejamento apresentadas pela Diretoria de Operações, com a análise de cada área.')}
      ${grade(lista, {}, 'Nenhuma CMP publicada ainda. Elas aparecem aqui quando a Gerência Financeira envia os slides.')}`;
    return { title: 'CMPs publicadas', crumbs: [['Carta de Planejamento', '#/cmp'], ['CMPs publicadas']], html };
  }

  window.CmpBiblioteca = { lerPptx, interpretarCmp, todas, porMes, contexto, trecho, salvar, remover, carregar };
  // Já busca as publicadas ao abrir o painel: a IA e o atalho da Carta usam porMes() sem esperar
  carregar();
  Object.assign(window.Pages, { bibliotecaPage, cmpsLeituraPage, cmpPublicadaPage });
})();
