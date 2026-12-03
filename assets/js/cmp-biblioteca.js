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
 *  - guardar o TEXTO na planilha do POT (aba [Painel - CMPs], via Apps Script),
 *    para todas as pessoas verem — em Gerenciar POT e na aba POT (consulta);
 *  - sem Apps Script conectado, guardar só neste navegador (reserva);
 *  - entregar o contexto de um mês para o motor da IA (pages-ia.js).
 *
 * SEGURANCA: o .pptx é um arquivo enviado pela pessoa, então é tratado como
 * dado não confiável — limites de tamanho (contra "zip bomb"), só os XML dos
 * slides são abertos, nada é executado e todo texto é escapado ao exibir.
 * Escrever exige a chave do Apps Script (só a Gerência Financeira tem); ler é
 * público para quem acessa o painel.
 *
 * Dependências: Fin (core.js), UI (ui.js), Sheets (sheets.js), Pages (pages.js).
 */
(function () {
  'use strict';

  const F = window.Fin;
  const U = window.UI;
  const S = window.Sheets;
  const P = window.Pages;
  const { pageHead, sectionHead, cmpTabs } = P._h;
  const esc = F.esc;
  const I = U.icon;

  const KEY = 'potcmp.cmps.v1';
  const MAX_ARQUIVO = 80 * 1024 * 1024; // 80 MB: CMPs com imagens passam de 5 MB; acima disso é suspeito
  const MAX_XML = 4 * 1024 * 1024; // 4 MB por slide descompactado (texto de slide real fica em KB)
  const MAX_TOTAL = 40 * 1024 * 1024; // 40 MB somando todos os slides descompactados
  const MAX_SLIDES = 200;
  const MAX_CONTEUDO = 48000; // caracteres: uma célula do Sheets aceita 50.000 (margem para o JSON)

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
   * @returns {{mes:string|null, titulo:string, autores:string, geral:string[], centros:Object<string,string>, dados:Array<{centro:string|null, titulo:string, linhas:string[]}>, outros:string[], nSlides:number}}
   */
  function interpretarCmp(slides, nomeArquivo) {
    const capa = slides[0] ? slides[0].linhas : [];
    const autores = (capa.find((l) => /escrit[ao] por/i.test(l)) || '').replace(/^.*?por:?\s*/i, '');
    const res = { mes: mesDe(capa.join(' ')) || mesDe(nomeArquivo), titulo: capa[0] || nomeArquivo, autores, geral: [], centros: {}, dados: [], outros: [], nSlides: slides.length };
    slides.slice(1).forEach((s) => {
      const L = s.linhas;
      const corpo = L.filter((l) => l.length > 120); // parágrafos de análise; rótulos de gráfico são curtos
      const tudo = L.join(' ');
      // Título = primeira linha curta com palavra-chave (o corpo pode citar "análise" no meio)
      const titulo = L.find((l) => l.length <= 80 && /an[aá]lise|vis[aã]o geral|^dados|considera|panorama|distribui/i.test(l)) || L[0] || '';
      if (/vis[aã]o geral|considera[cç][oõ]es|distribui[cç][aã]o|panorama/i.test(titulo) && corpo.length) {
        res.geral.push(...corpo);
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
    return res;
  }

  /* ------------------------------------------------------------------ */
  /* Armazenamento                                                       */
  /* ------------------------------------------------------------------ */

  /** CMPs guardadas só neste navegador (sem Apps Script conectado). */
  function locais() {
    try { return (JSON.parse(localStorage.getItem(KEY) || '[]') || []).map((c) => ({ ...c, origem: 'local' })); } catch (e) { return []; }
  }
  function gravarLocais(lista) {
    try { localStorage.setItem(KEY, JSON.stringify(lista.map(({ origem, ...c }) => c))); } catch (e) { throw new Error('Sem espaço neste navegador para guardar mais CMPs. Remova alguma antiga.'); }
  }

  /**
   * Todas as CMPs, da mais recente para a mais antiga: as da planilha (vistas
   * por todos) e, para meses que não estão lá, as guardadas só neste navegador.
   */
  function todas() {
    const planilha = ((F.D && F.D.cmps) || []).map((c) => ({ ...c, origem: 'planilha' }));
    const meses = new Set(planilha.map((c) => c.mes));
    return [...planilha, ...locais().filter((c) => !meses.has(c.mes))]
      .sort((a, b) => String(b.mes).localeCompare(String(a.mes)));
  }

  /**
   * Conteúdo gravado na planilha, dentro do limite de uma célula. Se passar,
   * corta primeiro os "outros trechos" e depois encurta os textos mais longos.
   */
  function conteudo(cmp) {
    const base = { titulo: cmp.titulo, autores: cmp.autores, arquivo: cmp.arquivo, nSlides: cmp.nSlides, geral: cmp.geral, centros: cmp.centros, dados: cmp.dados, outros: cmp.outros };
    let txt = JSON.stringify(base);
    if (txt.length > MAX_CONTEUDO) { base.outros = []; txt = JSON.stringify(base); }
    for (let lim = 3000; txt.length > MAX_CONTEUDO && lim >= 400; lim -= 400) {
      base.geral = base.geral.map((x) => x.slice(0, lim));
      Object.keys(base.centros).forEach((k) => { base.centros[k] = base.centros[k].slice(0, lim * 2); });
      txt = JSON.stringify(base);
    }
    if (txt.length > MAX_CONTEUDO) throw new Error('O texto desta CMP é grande demais para a planilha.');
    return txt;
  }

  /**
   * Guarda (ou substitui) a CMP de um mês. Com Apps Script conectado, vai para
   * a planilha (todos veem); sem ele, fica só neste navegador.
   * @returns {Promise<'planilha'|'local'>}
   * @throws {Error} falha do Apps Script ou falta de espaço local
   */
  async function salvar(cmp) {
    if (S.canWrite()) {
      await S.post('saveCmp', { month: cmp.mes, title: cmp.titulo, authors: cmp.autores, file: cmp.arquivo, link: cmp.link || '', content: conteudo(cmp) });
      // A versão local do mesmo mês deixa de ser necessária
      gravarLocais(locais().filter((x) => x.mes !== cmp.mes));
      return 'planilha';
    }
    gravarLocais([...locais().filter((x) => x.mes !== cmp.mes), cmp]);
    return 'local';
  }

  /** Remove a CMP de um mês (da planilha, se estiver lá, e deste navegador). */
  async function remover(mes) {
    const naPlanilha = ((F.D && F.D.cmps) || []).some((c) => c.mes === mes);
    if (naPlanilha) {
      if (!S.canWrite()) throw new Error('Para remover uma CMP compartilhada, conecte o Apps Script com a chave em Configurações.');
      await S.post('deleteCmp', { month: mes });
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

  /** Link dos slides aceito: só Google Drive/Slides/Docs (mesma regra do Apps Script). */
  const LINK_RE = /^https:\/\/(docs|drive)\.google\.com\//;

  /**
   * Cartão de uma CMP.
   * @param {Object} c
   * @param {{previa?:boolean, gestao?:boolean, aberto?:boolean}} [o]
   *   previa = recém-lida (ainda não salva); gestao = mostra remover e situação;
   *   aberto = já abre o texto (link direto para um mês)
   */
  function cartao(c, o = {}) {
    const centros = Object.keys(c.centros || {});
    const geral = c.geral || [], dados = c.dados || [], outros = c.outros || [];
    const nome = (id) => esc(F.centerById[id] ? F.centerById[id].name : id);
    const origem = c.origem === 'local'
      ? '<span class="chip chip-warn" title="Só quem enviou vê esta CMP">Só neste navegador</span>'
      : '<span class="chip chip-ok">Compartilhada</span>';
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
      <details class="bib-det"${o.aberto ? ' open' : ''}><summary class="btn btn-quiet btn-sm">${o.gestao ? 'Ver o texto extraído' : 'Ler a carta'}</summary>
        ${geral.length ? `<h4 class="label">Visão geral</h4>${geral.map((x) => `<p>${esc(x)}</p>`).join('')}` : ''}
        ${centros.map((id) => `<h4 class="label">${nome(id)}</h4>${String(c.centros[id]).split('\n\n').map((x) => `<p>${esc(x)}</p>`).join('')}`).join('')}
        ${dados.map((d) => `<h4 class="label">${esc(d.titulo)}</h4><p class="bib-dados">${(d.linhas || []).map(esc).join(' · ')}</p>`).join('')}
        ${outros.length ? `<h4 class="label">Outros trechos</h4>${outros.map((x) => `<p>${esc(x)}</p>`).join('')}` : ''}
      </details>
    </article>`;
  }

  /** Lista de cartões (ou estado vazio). */
  function grade(lista, o, vazioMsg) {
    return `<div class="bib-grid">${lista.map((c) => cartao(c, { ...o, aberto: o.abrir === c.mes })).join('') || `<div class="empty">${vazioMsg}</div>`}</div>`;
  }

  /**
   * Gestão: envio de .pptx, prévia do que foi entendido e lista com remoção.
   * @param {Object} ctx
   */
  function bibliotecaPage(ctx) {
    const lista = todas();
    const compartilha = S.canWrite();
    const anos = [...new Set(F.dataMonths.map((m) => m.slice(0, 4)))];
    const mesesOpc = anos.flatMap((y) => F.MESES.map((_, i) => `${y}-${String(i + 1).padStart(2, '0')}`)).reverse();
    const nLocais = lista.filter((c) => c.origem === 'local').length;
    const html = `
      ${cmpTabs('biblioteca')}
      ${pageHead('Análises da CMP / Biblioteca', 'Biblioteca de CMPs', 'Envie as Cartas Mensais feitas em slides. Elas ficam disponíveis para todos na aba POT e viram base para a IA: o motivo dos desvios, dados de vendas e decisões que não aparecem no POT.')}
      ${compartilha ? '' : `<div class="panel notice" style="margin-bottom:var(--s24)"><span class="label tone-warn">Envio só local</span><p class="body-sm" style="margin-top:8px;max-width:720px">Para a CMP aparecer para todos, ela é gravada na planilha do POT pelo Apps Script. Conecte o Apps Script e a chave em <a href="#/configuracoes" class="text-cloud" style="text-decoration:underline">Configurações</a>. Sem isso, a CMP fica só neste navegador.</p></div>`}
      <section aria-labelledby="bib-envio">
        <label class="bib-drop" id="bib-drop" for="bib-arquivo">
          <input type="file" id="bib-arquivo" accept=".pptx,application/vnd.openxmlformats-officedocument.presentationml.presentation" class="sr-only">
          <span class="bib-drop-ic">${I('upload')}</span>
          <span><b id="bib-envio">Arraste a CMP (.pptx) aqui ou clique para escolher</b>
          <span class="body-sm">O arquivo é lido neste navegador; só o texto vai para a planilha. Do Google Slides: Arquivo → Fazer download → Microsoft PowerPoint.</span></span>
        </label>
        <p class="body-sm" id="bib-msg" role="status"></p>
        <div id="bib-previa-box"></div>
      </section>
      <section class="section" aria-labelledby="bib-lista">
        ${sectionHead('Biblioteca', `<span id="bib-lista">${lista.length ? `${lista.length} ${lista.length === 1 ? 'CMP' : 'CMPs'}` : 'Nenhuma CMP ainda'}</span>`)}
        ${nLocais && compartilha ? `<p class="body-sm tone-warn" style="margin-bottom:var(--s12)">${nLocais} ${nLocais === 1 ? 'CMP está' : 'CMPs estão'} só neste navegador. <button type="button" class="btn btn-ghost btn-sm" data-publicar>${I('upload')} Compartilhar com todos</button></p>` : ''}
        ${grade(lista, { gestao: true }, 'As CMPs enviadas aparecem aqui e na aba POT. A IA usa a do mês pedido e a do mês anterior.')}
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
              <label class="bib-link"><span class="label">Link dos slides (opcional)</span><input class="input" id="bib-link" placeholder="https://docs.google.com/presentation/d/…" autocomplete="off" spellcheck="false"></label>
              <button type="button" class="btn btn-primary" id="bib-ok">${I('check')} ${compartilha ? 'Salvar e compartilhar' : 'Salvar neste navegador'}</button>
              <button type="button" class="btn btn-quiet" id="bib-cancelar">Cancelar</button>
            </div>`;
          box.querySelector('#bib-cancelar').addEventListener('click', () => { box.innerHTML = ''; });
          const ok = box.querySelector('#bib-ok');
          ok.addEventListener('click', async () => {
            cmp.mes = box.querySelector('#bib-mes').value;
            const link = box.querySelector('#bib-link').value.trim();
            if (link && !LINK_RE.test(link)) { msg.innerHTML = '<span class="tone-over">O link precisa ser do Google Slides ou Google Drive (https://docs.google.com/… ou https://drive.google.com/…).</span>'; return; }
            cmp.link = link;
            if (porMes(cmp.mes) && !(await U.confirm({ title: `Substituir a CMP de ${F.monthLabel(cmp.mes)}?`, message: 'Já existe uma CMP para esse mês. Ela será trocada por esta para todos.', confirmLabel: 'Substituir' }))) return;
            cmp.enviadaEm = new Date().toLocaleDateString('pt-BR');
            ok.disabled = true; ok.textContent = compartilha ? 'Gravando na planilha…' : 'Salvando…';
            try {
              const onde = await salvar(cmp);
              U.toast(onde === 'planilha' ? `CMP de ${F.monthLabel(cmp.mes)} compartilhada com todos.` : `CMP de ${F.monthLabel(cmp.mes)} guardada neste navegador.`);
              if (onde === 'planilha') await window.App.reload(true); else ctx.render(true);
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
          // Envia para a planilha as CMPs que ficaram só neste navegador
          if (e.target.closest('[data-publicar]')) {
            const pend = locais();
            try { for (const c of pend) await salvar(c); } catch (ex) { U.toast(ex.message); return; }
            U.toast(`${pend.length} ${pend.length === 1 ? 'CMP compartilhada' : 'CMPs compartilhadas'} com todos.`);
            await window.App.reload(true);
            return;
          }
          const r = e.target.closest('[data-remover]');
          if (!r) return;
          const mes = r.dataset.remover;
          if (!(await U.confirm({ title: `Remover a CMP de ${F.monthLabel(mes)}?`, message: 'Ela some da biblioteca de todos e deixa de ser usada pela IA. O arquivo original não é afetado.', confirmLabel: 'Remover', danger: true }))) return;
          try { await remover(mes); } catch (ex) { U.toast(ex.message); return; }
          await window.App.reload(true);
        });
      },
    };
  }

  /**
   * Consulta (aba POT): as CMPs da biblioteca para leitura. `?mes=AAAA-MM`
   * abre direto a carta daquele mês.
   * @param {Object} ctx
   * @param {{mes?:string}} [query]
   */
  function cmpsLeituraPage(ctx, query = {}) {
    const lista = todas().filter((c) => c.origem === 'planilha' || P._h.gestao());
    const html = `
      ${cmpTabs('biblioteca')}
      ${pageHead('Carta de Planejamento / CMPs', 'CMPs publicadas', 'As Cartas Mensais de Planejamento apresentadas pela Diretoria de Operações, com a análise de cada área.')}
      ${grade(lista, { abrir: query.mes }, 'Nenhuma CMP publicada ainda. Elas aparecem aqui quando a Gerência Financeira envia os slides.')}`;
    return {
      title: 'CMPs publicadas', crumbs: [['Carta de Planejamento', '#/cmp'], ['CMPs publicadas']], html,
      mount(view) {
        // Link direto para um mês: rola até a carta (já aberta)
        const alvo = query.mes && view.querySelector(`#cmp-${CSS.escape(query.mes)}`);
        if (alvo) alvo.scrollIntoView({ block: 'start' });
      },
    };
  }

  window.CmpBiblioteca = { lerPptx, interpretarCmp, todas, porMes, contexto, trecho, salvar, remover };
  Object.assign(window.Pages, { bibliotecaPage, cmpsLeituraPage });
})();
