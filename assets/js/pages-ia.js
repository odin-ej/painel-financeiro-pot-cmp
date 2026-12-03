/**
 * pages-ia.js — IA da CMP.
 *
 * Duas telas usam o mesmo "motor":
 *  - #/cmp/gerar         (consulta) — a pessoa escreve um pedido em linguagem
 *                        natural e recebe a carta/análise pronta;
 *  - #/gerenciar/cmp/ia  (gestão)   — Gestor de IA: escolhe tipo de documento,
 *                        meses (de anos diferentes), centros e instruções, e
 *                        pode salvar o resultado como análise do mês.
 *
 * Como gera:
 *  1. `gerar()` monta, sem IA, um documento com os números reais da planilha.
 *     Ele serve de reserva (IA fora do ar, limite do dia, painel fora da
 *     plataforma) e define o formato ({titulo, subtitulo, blocos}).
 *  2. `gerarComIa()` monta o contexto (números por período e centro + textos
 *     das CMPs da Biblioteca) e pede à plataforma ('painel-pot:ia:gerar'). A
 *     plataforma chama o Claude no servidor, confere a permissão e o limite
 *     diário do nível hierárquico, e devolve o documento no mesmo formato.
 *
 * SEGURANCA: a chave da IA fica só no servidor da plataforma, nunca neste
 * código, que é público no GitHub Pages. Fora da plataforma não há IA.
 *
 * Dependências: Fin (core.js), UI (ui.js), Pages (pages.js), Embed (embed.js),
 * CmpBiblioteca (cmp-biblioteca.js).
 */
(function () {
  'use strict';

  const F = window.Fin;
  const U = window.UI;
  const P = window.Pages;
  const { pageHead, sectionHead, cmpTabs, gestao, incomeForPeriod } = P._h;
  const esc = F.esc;
  const I = U.icon;

  const HIST_KEY = 'potcmp.ia.historico.v1';
  const HIST_MAX = 8; // gerações lembradas — o suficiente para retomar o trabalho da semana
  // Espera máxima pela IA: a rota da plataforma tem até 120 s; +30 s de folga de rede
  const TEMPO_IA_MS = 150000;
  /** Mensagem do pedido de geração (atendida por PainelPotEmbed na plataforma). */
  const MSG_IA = 'painel-pot:ia:gerar';

  /** Tipos de documento que o Gestor de IA sabe produzir. */
  const TIPOS = [
    { id: 'carta', label: 'Carta de Planejamento', desc: 'Documento completo do período, pronto para a diretoria.' },
    { id: 'comparativa', label: 'CMP comparativa', desc: 'Coloca meses ou períodos lado a lado (ex.: JAN 26 × JAN 25).' },
    { id: 'analise', label: 'Análises por centro', desc: 'Um parágrafo por centro de custo, para salvar na CMP.' },
  ];

  /* ------------------------------------------------------------------ */
  /* Interpretação do pedido                                             */
  /* ------------------------------------------------------------------ */

  // Abreviações aceitas por mês ("set" e "out" só valem como palavra inteira)
  const MES_RE = /\b(janeiro|jan|fevereiro|fev|mar[cç]o|mar|abril|abr|maio|mai|junho|jun|julho|jul|agosto|ago|setembro|set|outubro|out|novembro|nov|dezembro|dez)\b\.?(?:\s*(?:\/|de|-)?\s*((?:20)?\d{2})\b)?/gi;
  const TRI_RE = /\b([1-4])\s*[ºo°]?\s*tri(?:mestre)?\b(?:\s*(?:\/|de|-)?\s*((?:20)?\d{2})\b)?/gi;
  // Intervalo "outubro a dezembro de 2026" / "jan-mar/26": vira UM período contínuo
  const MES_NOME = 'janeiro|jan|fevereiro|fev|mar[cç]o|mar|abril|abr|maio|mai|junho|jun|julho|jul|agosto|ago|setembro|set|outubro|out|novembro|nov|dezembro|dez';
  const RANGE_RE = new RegExp(`\\b(${MES_NOME})\\b\\.?\\s*(?:a|até|ate|-)\\s*(${MES_NOME})\\b\\.?(?:\\s*(?:\\/|de|-)?\\s*((?:20)?\\d{2})\\b)?`, 'gi');

  /** Índice 1–12 do mês a partir do nome ou abreviação. */
  function mesIdx(nome) {
    const n = F.norm(nome).slice(0, 3);
    return ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'].indexOf(n) + 1;
  }

  /** "25" → 2025, "2026" → 2026, vazio → ano do último mês com dados. */
  function anoDe(txt) {
    if (!txt) return Number(F.lastMonth.slice(0, 4));
    return txt.length === 2 ? 2000 + Number(txt) : Number(txt);
  }

  /**
   * Lê um pedido em português e extrai meses, trimestres, centros e intenção.
   * Cada mês ou trimestre citado vira um "grupo" — é o que a CMP comparativa
   * coloca lado a lado.
   *
   * @param {string} texto
   * @returns {{grupos:string[][], centros:string[], comparar:boolean}}
   * @example
   * interpretar('Compare janeiro de 25 com janeiro de 26')
   * // → { grupos: [['2025-01'], ['2026-01']], centros: [], comparar: true }
   */
  function interpretar(texto) {
    let t = String(texto || '');
    const grupos = [];
    const add = (ms) => { if (ms.length && !grupos.some((g) => g.join() === ms.join())) grupos.push(ms); };
    let m;
    // Intervalos primeiro; o trecho é apagado para não ser lido de novo como meses avulsos
    t = t.replace(RANGE_RE, (_, de, ate, ano) => {
      const y = anoDe(ano); const i = mesIdx(de); const j = mesIdx(ate);
      if (i && j && i <= j) add(Array.from({ length: j - i + 1 }, (_, k) => `${y}-${String(i + k).padStart(2, '0')}`));
      return ' ';
    });
    TRI_RE.lastIndex = 0;
    while ((m = TRI_RE.exec(t))) {
      const y = anoDe(m[2]); const q = Number(m[1]);
      add([1, 2, 3].map((i) => `${y}-${String((q - 1) * 3 + i).padStart(2, '0')}`));
    }
    MES_RE.lastIndex = 0;
    while ((m = MES_RE.exec(t))) {
      const i = mesIdx(m[1]);
      if (i) add([`${anoDe(m[2])}-${String(i).padStart(2, '0')}`]);
    }
    const nt = F.norm(texto);
    const centros = F.centers.filter((c) => c.id !== 'sem-centro' && nt.includes(F.norm(c.name))).map((c) => c.id);
    // Só compara quando o pedido diz isso; "janeiro, maio e agosto" sem a palavra = meses somados
    const comparar = /compar|versus|\bvs\b|\bx\b|contra|em relacao|diferenca entre/.test(nt);
    return { grupos, centros, comparar };
  }

  /* ------------------------------------------------------------------ */
  /* "Motor" de geração (protótipo determinístico)                       */
  /* ------------------------------------------------------------------ */

  /** "2026-01" → "JAN 26" (padrão curto do painel: maiúsculo, sem barra). */
  const mesCurto = (m) => `${F.MESES_CURTOS[Number(m.slice(5)) - 1].toUpperCase()} ${m.slice(2, 4)}`;

  /** Rótulo curto de um grupo de meses: "JAN 26", "4º TRI 26", "JAN 26 + FEV 26". */
  function rotuloGrupo(ms) {
    if (ms.length === 3 && Number(ms[0].slice(5)) % 3 === 1 && ms[0].slice(0, 4) === ms[2].slice(0, 4)) return `${Math.ceil(Number(ms[0].slice(5)) / 3)}º TRI ${ms[0].slice(2, 4)}`;
    return ms.map(mesCurto).join(' + ');
  }

  /** Variação percentual segura (null quando a base é zero). */
  function variacao(de, para) { return de ? ((para - de) / de) * 100 : null; }

  /**
   * Gera o documento pedido. PROTÓTIPO: texto montado a partir dos dados.
   * TODO: substituir por chamada ao backend de IA mantendo entrada e saída.
   *
   * @param {{tipo:string, grupos:string[][], centros:string[], instrucoes:string}} pedido
   * @returns {{titulo:string, subtitulo:string, blocos:Array<{titulo:string, paragrafos?:string[], lista?:string[], tabela?:{cab:string[], linhas:string[][]}}>, avisos:string[]}}
   */
  function gerar(pedido) {
    const avisos = [];
    // Descarta meses sem nenhum dado na planilha (avisando quais foram)
    const grupos = pedido.grupos.map((g) => {
      const ok = g.filter((m) => F.dataMonths.includes(m));
      if (ok.length < g.length) avisos.push(`Sem dados na planilha para ${g.filter((m) => !ok.includes(m)).map((m) => F.monthLabel(m)).join(', ')} — ${ok.length ? 'considerado só o que existe' : 'período ignorado'}.`);
      return ok;
    }).filter((g) => g.length);
    if (!grupos.length) return { titulo: 'Nada para analisar', subtitulo: 'Nenhum dos meses pedidos tem dados na planilha.', blocos: [], avisos };

    const centros = (pedido.centros.length ? pedido.centros : F.centers.filter((c) => c.id !== 'sem-centro').map((c) => c.id));
    const nomesCentros = centros.map((id) => F.centerById[id].name);
    const blocos = [];
    const comparativa = pedido.tipo === 'comparativa' && grupos.length > 1;

    if (comparativa) {
      const ps = grupos.map((g) => F.customPeriod(g));
      const ags = ps.map((p) => F.aggregate(p));
      const rot = grupos.map(rotuloGrupo);
      const [a0, aN] = [ags[0], ags[ags.length - 1]];
      const dv = variacao(a0.total.realized, aN.total.realized);
      blocos.push({ titulo: 'Síntese', paragrafos: [
        `Entre ${rot[0]} e ${rot[rot.length - 1]}, o gasto realizado ${dv === null ? 'passou' : dv >= 0 ? 'subiu' : 'caiu'} de ${F.money(a0.total.realized)} para ${F.money(aN.total.realized)}${dv === null ? '' : ` (${F.signedPct(dv)})`}.`
        + ` A execução do orçamento foi de ${F.pct(a0.total.pct)} para ${F.pct(aN.total.pct)}.`,
      ] });
      blocos.push({ titulo: 'Lado a lado', tabela: {
        cab: ['Centro', ...rot.map((r) => `${r} · realizado`), 'Variação'],
        linhas: centros.map((id) => {
          const vs = ags.map((ag) => ag.byCenter[id].realized);
          const v = variacao(vs[0], vs[vs.length - 1]);
          return [F.centerById[id].name, ...vs.map((x) => F.money(x)), v === null ? '—' : F.signedPct(v)];
        }).concat([['Total', ...ags.map((ag) => F.money(ag.total.realized)), dv === null ? '—' : F.signedPct(dv)]]),
      } });
      // Maiores mudanças por categoria entre o primeiro e o último grupo
      const mud = Object.keys(aN.byCat).filter((id) => centros.includes(aN.byCat[id].centerId))
        .map((id) => ({ nome: aN.byCat[id].name, centro: F.centerById[aN.byCat[id].centerId].name, d: aN.byCat[id].realized - a0.byCat[id].realized }))
        .filter((x) => Math.abs(x.d) > 0.005).sort((x, y) => Math.abs(y.d) - Math.abs(x.d)).slice(0, 5);
      if (mud.length) blocos.push({ titulo: 'O que mais mudou', lista: mud.map((x) => `${x.nome} (${x.centro}): ${x.d > 0 ? 'mais' : 'menos'} ${F.money(Math.abs(x.d))} de ${rot[0]} para ${rot[rot.length - 1]}.`) });
      const subiu = centros.map((id) => ({ id, d: aN.byCenter[id].realized - a0.byCenter[id].realized })).sort((x, y) => y.d - x.d)[0];
      blocos.push({ titulo: 'Leitura', paragrafos: [subiu && subiu.d > 0
        ? `${F.centerById[subiu.id].name} foi o centro que mais aumentou o gasto (${F.money(subiu.d)} a mais). Vale confirmar se o aumento estava previsto no POT de ${rot[rot.length - 1]}.`
        : `Nenhum centro aumentou o gasto entre os períodos — o controle de despesas se manteve.`] });
    } else {
      const todos = [...new Set(grupos.flat())].sort();
      const p = F.customPeriod(todos);
      const a = F.aggregate(p);
      const t = a.total;
      const inc = incomeForPeriod(p);
      const nomeP = F.periodPhrase(p);
      if (pedido.tipo === 'comparativa') avisos.push('Para uma CMP comparativa, cite pelo menos dois meses ou trimestres. Gerei a carta do período somado.');
      blocos.push({ titulo: 'Síntese', paragrafos: [
        `Em ${nomeP}, foram realizados ${F.money(t.realized)} de ${F.money(t.planned)} planejados (${F.pct(t.pct)} de execução), ${t.devAbs <= 0 ? `${F.money(-t.devAbs)} abaixo` : `${F.money(t.devAbs)} acima`} do orçamento.`
        + (inc === null ? '' : ` As entradas somaram ${F.money(inc)}, com resultado de ${F.signedMoney(inc - t.realized)}.`),
      ] });
      if (pedido.tipo !== 'analise') {
        const tops = F.topSpending(p, 4).filter((x) => centros.includes(x.centerId));
        if (tops.length) blocos.push({ titulo: 'Principais gastos', lista: tops.map((x) => `${x.name} (${F.centerById[x.centerId].name}): ${F.money(x.realized)}${x.devPct === null ? ' — sem orçamento' : ` — ${F.signedPct(x.devPct)} contra o planejado`}.`) });
      }
      blocos.push({ titulo: pedido.tipo === 'analise' ? 'Análises por centro' : 'Desempenho das áreas', lista: centros.map((id) => F.draftAnalysis(p, id)) });
      const acima = Object.values(a.byCat).filter((c) => centros.includes(c.centerId) && (c.status === 'over' || c.status === 'unbudgeted')).sort((x, y) => y.devAbs - x.devAbs);
      if (pedido.tipo !== 'analise') blocos.push({ titulo: 'Pontos de atenção e próximos passos', lista: acima.length
        ? acima.slice(0, 4).map((c) => `${c.name} (${F.centerById[c.centerId].name}) ${c.status === 'unbudgeted' ? `teve ${F.money(c.realized)} sem orçamento — incluir no próximo POT ou cortar.` : `passou ${F.money(c.devAbs)} do planejado — rever a previsão ou o gasto.`}`)
        : ['Nenhuma categoria passou do orçamento — manter o ritmo e revisar sobras para o próximo trimestre.'] });
    }
    // Base da Biblioteca de CMPs: o texto das cartas em slides traz o que o POT
    // não tem (motivo dos desvios, dados de vendas, decisões). A IA de verdade
    // vai receber esses trechos como contexto; no protótipo eles são citados.
    const B = window.CmpBiblioteca;
    const base = B ? B.contexto(grupos.flat()) : [];
    if (base.length) {
      const linhas = [];
      base.forEach(({ mes, cmp, anterior }) => {
        const rot = `${anterior ? 'CMP anterior' : 'CMP'} de ${F.monthLabel(mes)}`;
        if (cmp.geral.length) linhas.push(`${rot} · visão geral: “${B.trecho(cmp.geral.join(' '))}”`);
        centros.forEach((id) => { if (cmp.centros[id]) linhas.push(`${rot} · ${F.centerById[id].name}: “${B.trecho(cmp.centros[id], 240)}”`); });
        cmp.dados.filter((d) => !d.centro || centros.includes(d.centro))
          .forEach((d) => linhas.push(`${rot} · ${d.titulo} (fora do POT): ${d.linhas.slice(0, 8).join(' · ')}`));
      });
      blocos.push({ titulo: 'Contexto das CMPs (Biblioteca)', lista: linhas.slice(0, 14) });
    } else {
      avisos.push('Nenhuma CMP destes meses na Biblioteca: a análise usa só os números do POT. As CMPs em slides são enviadas em Gerenciar POT › Análises da CMP › Biblioteca.');
    }
    const rotulos = grupos.map(rotuloGrupo);
    const tipo = TIPOS.find((x) => x.id === (comparativa ? 'comparativa' : pedido.tipo)) || TIPOS[0];
    return {
      titulo: comparativa ? `CMP comparativa · ${rotulos.join(' × ')}` : `${tipo.label} · ${F.periodLabel(F.customPeriod(grupos.flat()))}`,
      subtitulo: `${nomesCentros.length === F.centers.filter((c) => c.id !== 'sem-centro').length ? 'Todos os centros' : nomesCentros.join(', ')} · gerado em ${new Date().toLocaleDateString('pt-BR')}`,
      blocos, avisos, base: base.map((x) => x.mes), grupos, fonte: 'local',
    };
  }

  /* ------------------------------------------------------------------ */
  /* IA de verdade (via plataforma)                                      */
  /* ------------------------------------------------------------------ */

  /** Arredonda para centavos (o contexto vai menor e sem ruído de ponto flutuante). */
  const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

  /** Corta textos longos das CMPs para o contexto caber no limite da API. */
  const corta = (s, n) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n)}…` : t; };

  /**
   * Monta o contexto enviado à IA: números agregados de cada período e o texto
   * das CMPs publicadas. Só números e textos de análise — nada de chaves.
   *
   * @param {string[][]} grupos - períodos (cada um com seus meses)
   * @param {string[]} centros - ids dos centros pedidos (todos, se vazio)
   * @returns {object} contexto (a plataforma limita o tamanho a ~120 mil caracteres)
   */
  function contextoIa(grupos, centros) {
    const ids = centros.length ? centros : F.centers.filter((c) => c.id !== 'sem-centro').map((c) => c.id);
    const periodos = grupos.map((g) => {
      const p = F.customPeriod(g);
      const a = F.aggregate(p);
      const inc = incomeForPeriod(p);
      return {
        rotulo: rotuloGrupo(g),
        meses: g,
        total: { planejado: r2(a.total.planned), realizado: r2(a.total.realized), execucaoPct: a.total.pct == null ? null : r2(a.total.pct), entradas: inc === null ? null : r2(inc) },
        centros: ids.map((id) => {
          const c = a.byCenter[id] || {};
          return { id, nome: F.centerById[id].name, planejado: r2(c.planned), realizado: r2(c.realized), execucaoPct: c.pct == null ? null : r2(c.pct) };
        }),
        principaisGastos: F.topSpending(p, 8).filter((x) => ids.includes(x.centerId))
          .map((x) => ({ categoria: x.name, centro: F.centerById[x.centerId].name, realizado: r2(x.realized), desvioPct: x.devPct == null ? null : r2(x.devPct) })),
        acimaDoOrcamento: Object.values(a.byCat).filter((c) => ids.includes(c.centerId) && (c.status === 'over' || c.status === 'unbudgeted'))
          .sort((x, y) => y.devAbs - x.devAbs).slice(0, 12)
          .map((c) => ({ categoria: c.name, centro: F.centerById[c.centerId].name, realizado: r2(c.realized), acimaEm: r2(c.devAbs), semOrcamento: c.status === 'unbudgeted' })),
      };
    });
    const B = window.CmpBiblioteca;
    const cmps = (B ? B.contexto(grupos.flat()) : []).map(({ mes, cmp, anterior }) => ({
      mes, anterior: !!anterior,
      visaoGeral: corta((cmp.geral || []).join(' '), 3000),
      visoes: (cmp.visoes || []).map((v) => ({ papel: v.papel === 'diretor' ? 'Diretor de Operações' : 'Gerente Financeiro', nome: v.nome, texto: corta(v.textos.join(' '), 2500) })),
      centros: ids.filter((id) => cmp.centros && cmp.centros[id]).map((id) => ({ id, texto: corta(cmp.centros[id], 2000) })),
      dadosForaDoPot: (cmp.dados || []).filter((d) => !d.centro || ids.includes(d.centro)).slice(0, 10)
        .map((d) => ({ titulo: d.titulo, linhas: d.linhas.slice(0, 12).map((l) => corta(l, 200)) })),
    }));
    return { periodos, cmps };
  }

  /**
   * Gera o documento com a IA da plataforma; se não der, devolve o documento
   * automático (sem IA) com um aviso do motivo. Nunca rejeita.
   *
   * @param {{tipo:string, grupos:string[][], centros:string[], instrucoes:string}} pedido
   * @param {string} texto - pedido livre (consulta) ou instruções (gestão)
   * @returns {Promise<object>} documento no formato de docHtml (fonte 'ia' ou 'local')
   * @example const doc = await gerarComIa({tipo:'carta', grupos:[['2026-05']], centros:[], instrucoes:''}, 'Carta de maio')
   */
  async function gerarComIa(pedido, texto) {
    const local = gerar(pedido);
    if (!local.blocos.length) return local; // sem dados: nada a mandar para a IA
    const E = window.Embed;
    if (!E || !E.ativo) {
      local.avisos.unshift('A IA só funciona com o painel aberto dentro da plataforma (abas POT e Gerenciar POT). Este texto foi montado automaticamente com os números.');
      return local;
    }
    // A comparativa só existe com 2+ períodos; o local já caiu para carta quando faltou
    const tipo = pedido.tipo === 'comparativa' && local.grupos.length < 2 ? 'carta' : pedido.tipo;
    const ids = pedido.centros.length ? pedido.centros : F.centers.filter((c) => c.id !== 'sem-centro').map((c) => c.id);
    const r = await E.pedirPlataforma(MSG_IA, {
      tipo,
      pedido: String(texto || '').slice(0, 2000),
      centros: ids.map((id) => ({ id, nome: F.centerById[id].name })),
      contexto: contextoIa(local.grupos, pedido.centros),
    }, { tempoMs: TEMPO_IA_MS });
    if (r && r.ok && r.doc && Array.isArray(r.doc.blocos) && r.doc.blocos.length) {
      return {
        titulo: r.doc.titulo, subtitulo: r.doc.subtitulo, blocos: r.doc.blocos,
        analises: Array.isArray(r.doc.analises) ? r.doc.analises : [],
        avisos: local.avisos.filter((a) => /^Sem dados/.test(a)), // a falta de meses continua valendo
        base: local.base, grupos: local.grupos, fonte: 'ia', uso: r.uso || null,
      };
    }
    local.avisos.unshift(`A IA não gerou desta vez: ${(r && r.erro) || 'sem resposta'} Mostrando o texto automático, montado só com os números.`);
    local.uso = (r && r.uso) || null;
    return local;
  }

  /** Documento → texto simples (para copiar ou salvar como análise). */
  function docTexto(doc) {
    return [doc.titulo, doc.subtitulo, ...doc.blocos.map((b) => [
      `\n${b.titulo}`,
      ...(b.paragrafos || []),
      ...(b.lista || []).map((x) => `• ${x}`),
      ...(b.tabela ? [b.tabela.cab.join(' | '), ...b.tabela.linhas.map((l) => l.join(' | '))] : []),
    ].join('\n'))].join('\n');
  }

  /** Documento → HTML (todos os textos escapados: vêm de nomes da planilha). */
  function docHtml(doc) {
    // Selo da origem: o texto da IA sempre precisa de revisão humana antes de usar
    const selo = doc.fonte === 'ia' ? 'Gerado por IA · revisar antes de usar' : 'Texto automático · sem IA';
    const uso = doc.uso && typeof doc.uso.restantes === 'number'
      ? ` · ${doc.uso.restantes} ${doc.uso.restantes === 1 ? 'geração restante' : 'gerações restantes'} hoje` : '';
    return `<article class="ai-doc">
      <header class="ai-doc-head"><span class="label">${I('spark')} ${esc(selo + uso)}</span>
        <h2 class="h2">${esc(doc.titulo)}</h2><p class="body-sm">${esc(doc.subtitulo)}</p></header>
      ${doc.avisos.length ? `<div class="ai-avisos">${doc.avisos.map((a) => `<p>${esc(a)}</p>`).join('')}</div>` : ''}
      ${doc.blocos.map((b) => `<section class="ai-bloco"><h3 class="h3">${esc(b.titulo)}</h3>
        ${(b.paragrafos || []).map((x) => `<p>${esc(x)}</p>`).join('')}
        ${b.lista ? `<ul>${b.lista.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}
        ${b.tabela ? `<div class="table-wrap"><table class="t"><thead><tr>${b.tabela.cab.map((c, i) => `<th${i ? ' class="r"' : ''}>${esc(c)}</th>`).join('')}</tr></thead>
          <tbody>${b.tabela.linhas.map((l, li) => `<tr${li === b.tabela.linhas.length - 1 ? ' class="total-row"' : ''}>${l.map((c, i) => `<td class="${i ? 'r num' : 'strong'}">${esc(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>` : ''}
      </section>`).join('')}
    </article>`;
  }

  /* ------------------------------------------------------------------ */
  /* Histórico local                                                     */
  /* ------------------------------------------------------------------ */

  function lerHist() { try { return JSON.parse(localStorage.getItem(HIST_KEY) || '[]'); } catch (e) { return []; } }
  function gravarHist(item) {
    const h = [item, ...lerHist().filter((x) => x.rotulo !== item.rotulo)].slice(0, HIST_MAX);
    try { localStorage.setItem(HIST_KEY, JSON.stringify(h)); } catch (e) { /* sem armazenamento: segue sem histórico */ }
    return h;
  }

  /** Lista de gerações recentes (clicar refaz o pedido). */
  function histHtml(h) {
    if (!h.length) return '<p class="body-sm text-fog">As gerações aparecem aqui para você retomar depois.</p>';
    return `<div class="ai-hist">${h.map((x, i) => `<button class="ai-hist-item" data-hist="${i}"><span class="text-cloud">${esc(x.rotulo)}</span><span class="label">${esc(x.quando)}</span></button>`).join('')}</div>`;
  }

  /** Estado vazio do painel de resultado. */
  function vazio(msg) {
    return `<div class="ai-empty">${I('spark')}<p class="h3">${msg}</p><p class="body-sm">A IA escreve com os números reais da planilha e o texto das CMPs publicadas. Revise antes de usar.</p></div>`;
  }

  /**
   * Mostra "gerando…" enquanto a IA trabalha e, depois, o documento.
   * @param {HTMLElement} alvo
   * @param {Promise<object>} promessa - resultado de gerarComIa
   * @returns {Promise<object>} o documento exibido
   */
  async function exibir(alvo, promessa) {
    alvo.innerHTML = '<div class="ai-loading" role="status"><span class="ai-dot"></span><span class="ai-dot"></span><span class="ai-dot"></span><span>Gerando com IA… pode levar até 1 minuto.</span></div>';
    const doc = await promessa;
    alvo.innerHTML = docHtml(doc);
    return doc;
  }

  /* ------------------------------------------------------------------ */
  /* Consulta: Gerar CMP com IA (#/cmp/gerar)                            */
  /* ------------------------------------------------------------------ */

  /**
   * Tela de pedido livre: a pessoa descreve a carta que quer e recebe o texto.
   * Sem meses no pedido, usa o período global (o mesmo das outras abas).
   * @param {Object} ctx
   */
  function cmpGeneratePage(ctx) {
    const p = ctx.state.period;
    const ult = F.lastMonth;
    const ultAnoAnt = `${Number(ult.slice(0, 4)) - 1}${ult.slice(4)}`;
    const nomeMes = (m) => `${F.MESES[Number(m.slice(5)) - 1]} de ${m.slice(0, 4)}`;
    // Sugestões em cartões: título curto (o que a pessoa ganha) + o pedido que será enviado
    const sugestoes = [
      { ic: 'sort', t: 'Comparar com o ano anterior', s: `Compare ${nomeMes(ult)} com ${nomeMes(ultAnoAnt)}` },
      { ic: 'edit', t: 'Carta do período', s: `Carta de planejamento de ${F.periodPhrase(p)}` },
      { ic: 'alert', t: 'Centros acima do orçamento', s: `Quais centros passaram do orçamento em ${F.periodPhrase(p)}?` },
      { ic: 'chart', t: 'Resumo para a diretoria', s: 'Resuma o trimestre para a reunião de diretoria' },
    ];
    const html = `
      ${cmpTabs('ia')}
      ${pageHead('Carta de planejamento / IA', 'Gerar CMP com IA', 'Explique o que você precisa — período, comparação, centros, foco — e receba a carta pronta para revisar.')}
      <div class="ai-layout">
        <div class="ai-main">
          <form class="ai-prompt" id="ai-form">
            <label for="ai-texto" class="sr-only">Pedido para a IA</label>
            <textarea id="ai-texto" class="input" rows="3" placeholder="Ex.: Compare janeiro de 2026 com janeiro de 2025 e explique o que mudou em Institucional."></textarea>
            <div class="ai-prompt-foot">
              <span class="label">Sem meses no pedido? Uso o período do seletor: <strong class="text-cloud">${esc(F.periodLabel(p))}</strong></span>
              <button type="submit" class="btn btn-primary">${I('spark')} Gerar carta</button>
            </div>
          </form>
          <div class="ai-sugestoes" aria-label="Sugestões de pedido">${sugestoes.map((x) => `<button type="button" class="ai-sug" data-sug="${esc(x.s)}"><span class="ai-sug-ic">${I(x.ic)}</span><span class="ai-sug-tx"><b>${esc(x.t)}</b><span>${esc(x.s)}</span></span>${I('arrow', 'ai-sug-go')}</button>`).join('')}</div>
          <div class="ai-entendi" id="ai-entendi"></div>
          <div id="ai-saida">${vazio('Sua carta aparece aqui')}</div>
          <div class="ai-acoes" id="ai-acoes" hidden>
            <button class="btn btn-ghost btn-sm" data-copiar>${I('copy')} Copiar texto</button>
          </div>
        </div>
        <aside class="ai-side panel">
          <span class="label">Gerações recentes</span>
          <div id="ai-hist" style="margin-top:12px">${histHtml(lerHist())}</div>
        </aside>
      </div>`;

    return {
      title: 'Gerar CMP com IA', crumbs: [['Carta de Planejamento', '#/cmp'], ['Gerar com IA']], html,
      mount(view) {
        const ta = view.querySelector('#ai-texto');
        let ultimo = null;
        let ocupado = false; // evita gastar duas gerações com clique duplo
        const rodar = async (texto) => {
          if (ocupado) { U.toast('Aguarde a geração atual terminar.'); return; }
          ocupado = true;
          const botao = view.querySelector('#ai-form [type="submit"]');
          botao.disabled = true;
          const it = interpretar(texto);
          const grupos = it.grupos.length ? it.grupos : [F.periodMonths(p)];
          const tipo = it.comparar && grupos.length > 1 ? 'comparativa' : /analis/.test(F.norm(texto)) ? 'analise' : 'carta';
          view.querySelector('#ai-entendi').innerHTML = `<span class="label">Entendi:</span>
            <span class="chip">${esc((TIPOS.find((x) => x.id === tipo) || TIPOS[0]).label)}</span>
            ${grupos.map((g) => `<span class="chip">${esc(rotuloGrupo(g))}</span>`).join('')}
            <span class="chip">${it.centros.length ? esc(it.centros.map((id) => F.centerById[id].name).join(', ')) : 'Todos os centros'}</span>`;
          view.querySelector('#ai-acoes').hidden = true;
          try {
            ultimo = await exibir(view.querySelector('#ai-saida'), gerarComIa({ tipo, grupos, centros: it.centros, instrucoes: '' }, texto));
          } finally {
            ocupado = false;
            botao.disabled = false;
          }
          // Mostra quais CMPs da Biblioteca entraram como base
          if (ultimo.base && ultimo.base.length) view.querySelector('#ai-entendi').insertAdjacentHTML('beforeend', `<span class="chip chip-info">${I('book')} Base: ${esc(ultimo.base.map((m) => F.monthLabel(m)).join(', '))}</span>`);
          if (ultimo.blocos.length) view.querySelector('#ai-acoes').hidden = false;
          const h = gravarHist({ rotulo: texto.slice(0, 90), texto, quando: new Date().toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) });
          view.querySelector('#ai-hist').innerHTML = histHtml(h);
        };
        view.querySelector('#ai-form').addEventListener('submit', (e) => {
          e.preventDefault();
          const v = ta.value.trim();
          if (!v) { ta.focus(); U.toast('Escreva o que você quer na carta.'); return; }
          rodar(v);
        });
        // Ctrl/Cmd + Enter envia, como em chats
        ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) view.querySelector('#ai-form').requestSubmit(); });
        view.addEventListener('click', (e) => {
          const s = e.target.closest('[data-sug]'); if (s) { ta.value = s.dataset.sug; rodar(s.dataset.sug); return; }
          const hi = e.target.closest('[data-hist]'); if (hi) { const x = lerHist()[Number(hi.dataset.hist)]; if (x) { ta.value = x.texto; rodar(x.texto); } return; }
          if (e.target.closest('[data-copiar]') && ultimo) copiar(docTexto(ultimo));
        });
      },
    };
  }

  /** Copia para a área de transferência, com aviso (a API pode faltar em iframes). */
  async function copiar(texto) {
    try { await navigator.clipboard.writeText(texto); U.toast('Texto copiado.'); } catch (e) { U.toast('Não foi possível copiar automaticamente — selecione o texto e copie.'); }
  }

  /* ------------------------------------------------------------------ */
  /* Gestão: Gestor de IA (#/gerenciar/cmp/ia)                           */
  /* ------------------------------------------------------------------ */

  /**
   * Gestor de IA: monta o pedido com controles (tipo, meses, centros,
   * instruções) em vez de texto livre, e permite salvar o resultado como
   * análise mensal dos centros.
   * @param {Object} ctx
   */
  function aiStudioPage(ctx) {
    const p = ctx.state.period;
    const q = new URLSearchParams(location.hash.split('?')[1] || '');
    // Estado do formulário vive só nesta tela (não muda o período global)
    const st = {
      tipo: 'carta',
      grupos: [F.periodMonths(p).filter((m) => F.dataMonths.includes(m))].filter((g) => g.length),
      centros: q.get('centro') && F.centerById[q.get('centro')] ? [q.get('centro')] : [],
      doc: null,
    };
    const meses = F.dataMonths.slice().reverse();
    const centros = F.centers.filter((c) => c.id !== 'sem-centro');

    const html = `
      ${cmpTabs('ia')}
      ${pageHead('Análises da CMP / IA', 'Gestor de IA', 'Gere Cartas de Planejamento e análises — inclusive comparando meses de anos diferentes — e salve na CMP depois de revisar.',
        window.Embed && window.Embed.ativo
          ? '<span class="chip chip-info">IA conectada · revise antes de salvar</span>'
          : '<span class="chip chip-warn">Fora da plataforma · texto automático, sem IA</span>')}
      <div class="ai-layout studio">
        <form class="panel ai-form" id="st-form">
          <fieldset><legend class="label">1 · Tipo de documento</legend>
            <div class="ai-tipos">${TIPOS.map((t) => `<button type="button" class="ai-tipo" data-tipo="${t.id}" aria-pressed="${t.id === st.tipo}"><b>${t.label}</b><span>${t.desc}</span></button>`).join('')}</div>
          </fieldset>
          <fieldset><legend class="label">2 · Meses</legend>
            <p class="body-sm text-fog" id="st-meses-ajuda"></p>
            <div class="ai-grupos" id="st-grupos"></div>
            <div class="ai-add">
              ${U.select('st-mes', meses.map((m) => ({ value: m, label: F.monthLabel(m) })), meses[0], { label: 'Mês a adicionar' })}
              <button type="button" class="btn btn-ghost btn-sm" data-add="novo">${I('plus')} Novo período</button>
              <button type="button" class="btn btn-quiet btn-sm" data-add="junto">Somar ao último</button>
            </div>
            <button type="button" class="btn btn-quiet btn-sm" data-ano-anterior>${I('copy')} Comparar com o mesmo período do ano anterior</button>
          </fieldset>
          <fieldset><legend class="label">3 · Centros de custo</legend>
            <div class="ai-centros"><button type="button" class="toggle" data-centro="" aria-pressed="${!st.centros.length}">Todos</button>${centros.map((c) => `<button type="button" class="toggle" data-centro="${c.id}" aria-pressed="${st.centros.includes(c.id)}">${esc(c.name)}</button>`).join('')}</div>
          </fieldset>
          <fieldset><legend class="label">4 · Instruções para a IA <span class="text-fog">(opcional)</span></legend>
            <textarea class="input" id="st-instr" rows="3" placeholder="Ex.: tom formal, destacar riscos de caixa, no máximo 3 parágrafos por centro."></textarea>
          </fieldset>
          <button type="submit" class="btn btn-primary ai-gerar">${I('spark')} Gerar com IA</button>
        </form>
        <div class="ai-main">
          <div id="st-saida">${vazio('Configure o pedido ao lado e clique em Gerar')}</div>
          <div class="ai-acoes" id="st-acoes" hidden>
            <button class="btn btn-ghost btn-sm" data-copiar>${I('copy')} Copiar texto</button>
            <button class="btn btn-primary btn-sm" data-salvar>${I('check')} Salvar análises na CMP</button>
            <span class="body-sm text-fog" id="st-salvar-ajuda"></span>
          </div>
          <div class="panel" style="margin-top:var(--s24)">
            <span class="label">Como a IA funciona</span>
            <ol class="ai-passos">
              <li>Você escolhe o documento, os meses e os centros.</li>
              <li>A IA recebe os números agregados da planilha (nunca as chaves de acesso). Cada geração conta no limite diário do seu nível.</li>
              <li>As CMPs da <a href="#/gerenciar/cmp/biblioteca" class="text-cloud" style="text-decoration:underline">Biblioteca</a> entram como base: tom de escrita, motivos dos desvios e dados que o POT não tem.</li>
              <li>O texto volta para revisão; nada é publicado sem você salvar.</li>
              <li>Análises salvas aparecem na CMP marcadas como “Gerada por IA · revisar”.</li>
            </ol>
          </div>
        </div>
      </div>`;

    return {
      title: 'Gestor de IA', crumbs: [['Gerenciar POT', '#/gerenciar/pot'], ['Análises da CMP', '#/gerenciar/cmp'], ['Gestor de IA']], html,
      mount(view) {
        const desenharGrupos = () => {
          const comp = st.tipo === 'comparativa';
          view.querySelector('#st-meses-ajuda').textContent = comp
            ? 'Cada caixa é um período comparado. Ex.: JAN 26 numa caixa e JAN 25 em outra.'
            : 'Todos os meses escolhidos são somados num só período.';
          view.querySelector('#st-grupos').innerHTML = st.grupos.length
            ? st.grupos.map((g, gi) => `<div class="ai-grupo"><span class="label">${comp ? `Período ${gi + 1}` : 'Meses'}</span>
                <div class="ai-chips">${g.map((m) => `<span class="cmp-chip">${esc(F.monthLabel(m))}<a href="#" role="button" data-tirar="${gi}|${m}" aria-label="Remover ${esc(F.monthLabel(m))}">×</a></span>`).join('')}</div></div>`).join('')
            : '<p class="body-sm">Nenhum mês escolhido.</p>';
          view.querySelector('.ai-gerar').disabled = !st.grupos.length;
        };
        desenharGrupos();
        const form = view.querySelector('#st-form');
        form.addEventListener('click', (e) => {
          const tp = e.target.closest('[data-tipo]');
          if (tp) {
            st.tipo = tp.dataset.tipo;
            view.querySelectorAll('[data-tipo]').forEach((b) => b.setAttribute('aria-pressed', b === tp));
            // Na comparativa cada mês é um período; fora dela, tudo vira um período só
            if (st.tipo !== 'comparativa' && st.grupos.length > 1) st.grupos = [[...new Set(st.grupos.flat())].sort()];
            desenharGrupos(); return;
          }
          const ad = e.target.closest('[data-add]');
          if (ad) {
            const m = view.querySelector('#st-mes').value;
            if (ad.dataset.add === 'novo' && st.tipo === 'comparativa') { if (!st.grupos.some((g) => g.length === 1 && g[0] === m)) st.grupos.push([m]); }
            else {
              if (!st.grupos.length) st.grupos.push([]);
              const g = st.grupos[st.grupos.length - 1];
              if (!g.includes(m)) { g.push(m); g.sort(); }
            }
            desenharGrupos(); return;
          }
          if (e.target.closest('[data-ano-anterior]')) {
            const base = st.grupos[0] || F.periodMonths(p);
            const ant = base.map((m) => `${Number(m.slice(0, 4)) - 1}${m.slice(4)}`);
            st.tipo = 'comparativa';
            view.querySelectorAll('[data-tipo]').forEach((b) => b.setAttribute('aria-pressed', b.dataset.tipo === 'comparativa'));
            st.grupos = [ant, base];
            desenharGrupos(); return;
          }
          const tr = e.target.closest('[data-tirar]');
          if (tr) {
            e.preventDefault();
            const [gi, m] = tr.dataset.tirar.split('|');
            st.grupos[Number(gi)] = st.grupos[Number(gi)].filter((x) => x !== m);
            st.grupos = st.grupos.filter((g) => g.length);
            desenharGrupos(); return;
          }
          const ce = e.target.closest('[data-centro]');
          if (ce) {
            const id = ce.dataset.centro;
            st.centros = !id ? [] : st.centros.includes(id) ? st.centros.filter((x) => x !== id) : [...st.centros, id];
            view.querySelectorAll('[data-centro]').forEach((b) => b.setAttribute('aria-pressed', b.dataset.centro ? st.centros.includes(b.dataset.centro) : !st.centros.length));
          }
        });
        let ocupado = false; // evita gastar duas gerações com clique duplo
        form.addEventListener('submit', async (e) => {
          e.preventDefault();
          if (!st.grupos.length || ocupado) return;
          ocupado = true;
          const botao = view.querySelector('.ai-gerar');
          botao.disabled = true;
          view.querySelector('#st-acoes').hidden = true;
          const instrucoes = view.querySelector('#st-instr').value;
          try {
            st.doc = await exibir(view.querySelector('#st-saida'),
              gerarComIa({ tipo: st.tipo, grupos: st.grupos, centros: st.centros, instrucoes }, instrucoes));
          } finally {
            ocupado = false;
            botao.disabled = !st.grupos.length;
          }
          if (!st.doc.blocos.length) return;
          view.querySelector('#st-acoes').hidden = false;
          // Salvar só faz sentido para um único mês: as análises da CMP são mensais
          const um = st.tipo !== 'comparativa' && st.grupos.length === 1 && st.grupos[0].length === 1;
          view.querySelector('[data-salvar]').disabled = !um;
          view.querySelector('#st-salvar-ajuda').textContent = um ? `Grava um parágrafo por centro em ${F.monthLabel(st.grupos[0][0])}.` : 'Para salvar na CMP, gere para um único mês.';
        });
        view.addEventListener('click', (e) => {
          if (e.target.closest('[data-copiar]') && st.doc) { copiar(docTexto(st.doc)); return; }
          if (e.target.closest('[data-salvar]') && st.doc) salvar();
        });

        /** Salva o rascunho de cada centro como análise "IA" do mês (local; planilha quando houver Apps Script). */
        async function salvar() {
          const m = st.grupos[0][0];
          const per = F.customPeriod([m]);
          const ids = st.centros.length ? st.centros : centros.map((c) => c.id);
          const ok = await U.confirm({
            title: `Salvar ${ids.length} ${ids.length === 1 ? 'análise' : 'análises'} em ${F.monthLabel(m)}?`,
            message: 'Elas aparecem na CMP marcadas como “Gerada por IA · revisar” e substituem o que já estiver salvo nesses centros.',
            confirmLabel: 'Salvar na CMP',
          });
          if (!ok) return;
          // Texto da IA por centro quando ela devolveu (tipo "Análises por centro");
          // senão, o rascunho automático do centro
          const daIa = new Map((st.doc.analises || []).map((a) => [a.centro, a.texto]));
          ids.forEach((id) => F.saveAnalysis(m, id, daIa.get(id) || F.draftAnalysis(per, id), 'ai'));
          U.toast('Análises salvas — abra a CMP para revisar.');
        }
      },
    };
  }

  Object.assign(window.Pages, { cmpGeneratePage, aiStudioPage, _ia: { interpretar, gerar, gerarComIa, contextoIa, docTexto } });
})();
