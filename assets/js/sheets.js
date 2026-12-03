/**
 * sheets.js — conexão do painel com o Google Sheets.
 *
 * Responsabilidades:
 *  - ler ao vivo (export CSV público) a aba [GERAL] e a [Lista de Categorias]
 *    da planilha do POT e a aba Operações da planilha de indicadores;
 *  - converter as linhas da planilha no modelo do painel
 *    (centros → categorias → itens planejados → lançamentos realizados);
 *  - interpretar os blocos de "Outros Indicadores" de forma genérica
 *    (qualquer bloco novo criado na planilha aparece automaticamente);
 *  - guardar a última leitura bem-sucedida no navegador, usada se o Google
 *    estiver indisponível;
 *  - enviar escritas (construção do POT, análises) ao Apps Script.
 *
 * Dependências: window.PAINEL_CONFIG (config.js).
 */
(function () {
  'use strict';

  const C = window.PAINEL_CONFIG;
  // v3: cache guarda uma cópia por planilha de indicadores (um Painel de Bordo por ano)
  const CACHE_KEY = 'potcmp.sheets.cache.v3';
  const URL_KEY = 'potcmp.appsScriptUrl';
  const TOKEN_KEY = 'potcmp.appsScriptToken';
  const FONTES_KEY = 'potcmp.fontes.v1';

  /* ------------------------------------------------------------------ */
  /* Fontes de dados editáveis (Configurações)                           */
  /* ------------------------------------------------------------------ */

  // IDs de planilha do Google: letras, números, "-" e "_" (≈44 caracteres)
  const ID_RE = /^[A-Za-z0-9_-]{20,100}$/;
  const GID_RE = /^\d{1,12}$/;

  /** Fontes padrão, tiradas do config.js (usadas até alguém salvar outras). */
  const PADRAO = {
    pot: { spreadsheetId: C.pot.spreadsheetId, gidGeral: C.pot.gidGeral, gidCategorias: C.pot.gidCategorias },
    indicadores: [{ ano: C.indicadores.ano || new Date().getFullYear(), spreadsheetId: C.indicadores.spreadsheetId, gid: C.indicadores.gid }],
  };

  /** Link de edição de uma aba. Montado só a partir do ID validado (nunca de texto livre). */
  function editUrl(id, gid) {
    return `https://docs.google.com/spreadsheets/d/${id}/edit${gid ? `#gid=${gid}` : ''}`;
  }

  /**
   * Extrai ID e aba (gid) de um link do Google Sheets — ou aceita o ID puro.
   * SEGURANCA: só o ID é aproveitado; o painel nunca acessa a URL colada, então
   * um link de outro site não vira requisição para outro host.
   * @param {string} texto - link copiado da barra de endereço ou ID
   * @returns {{spreadsheetId:string, gid:string|null}|null}
   * @example lerLinkPlanilha('https://docs.google.com/spreadsheets/d/1abc…/edit#gid=230818536')
   * // → { spreadsheetId: '1abc…', gid: '230818536' }
   */
  function lerLinkPlanilha(texto) {
    const t = String(texto || '').trim();
    const m = t.match(/\/spreadsheets\/d\/([A-Za-z0-9_-]+)/);
    const id = m ? m[1] : t;
    if (!ID_RE.test(id)) return null;
    const g = t.match(/[#&?]gid=(\d+)/);
    return { spreadsheetId: id, gid: g ? g[1] : null };
  }

  /** Fontes em uso: as salvas neste navegador ou as padrão. */
  function fontes() {
    try {
      const f = JSON.parse(localStorage.getItem(FONTES_KEY) || 'null');
      if (f && f.pot && Array.isArray(f.indicadores) && f.indicadores.length) return f;
    } catch (e) { /* armazenamento indisponível: usa o padrão */ }
    return JSON.parse(JSON.stringify(PADRAO));
  }

  /**
   * Valida fontes antes de salvar.
   * @returns {string[]} mensagens de erro (vazio = ok)
   */
  function validarFontes(f) {
    const e = [];
    if (!ID_RE.test(f.pot.spreadsheetId || '')) e.push('Link da planilha do POT inválido.');
    if (!GID_RE.test(f.pot.gidGeral || '')) e.push('Informe a aba [GERAL] do POT (número depois de gid= no link).');
    if (f.pot.gidCategorias && !GID_RE.test(f.pot.gidCategorias)) e.push('Aba [Lista de Categorias] inválida.');
    if (!f.indicadores.length) e.push('Adicione pelo menos um Painel de Bordo.');
    const anos = new Set();
    f.indicadores.forEach((x, i) => {
      const n = `Painel de Bordo ${x.ano || `#${i + 1}`}`;
      if (!(x.ano >= 2000 && x.ano <= 2100)) e.push(`${n}: ano inválido.`);
      else if (anos.has(x.ano)) e.push(`${n}: ano repetido.`);
      anos.add(x.ano);
      if (!ID_RE.test(x.spreadsheetId || '')) e.push(`${n}: link inválido.`);
      if (!GID_RE.test(x.gid || '')) e.push(`${n}: informe a aba Operações (gid).`);
    });
    return e;
  }

  /**
   * Aplica as fontes no PAINEL_CONFIG em memória. As telas continuam lendo
   * C.pot.url / C.indicadores.url, então não precisam conhecer este mecanismo;
   * C.indicadores.url aponta para o Painel de Bordo mais recente.
   */
  function aplicarFontes(f) {
    Object.assign(C.pot, f.pot, { url: editUrl(f.pot.spreadsheetId, f.pot.gidGeral) });
    const lista = f.indicadores.slice().sort((a, b) => a.ano - b.ano);
    const ult = lista[lista.length - 1];
    C.indicadores.planilhas = lista.map((x) => ({ ...x, url: editUrl(x.spreadsheetId, x.gid) }));
    Object.assign(C.indicadores, { ano: ult.ano, spreadsheetId: ult.spreadsheetId, gid: ult.gid, url: editUrl(ult.spreadsheetId, ult.gid) });
  }

  /**
   * Salva as fontes neste navegador e as aplica.
   * NOTA: ficam por navegador (como a chave do Apps Script). Para valer para
   * todos, atualize também o config.js no repositório.
   * @throws {Error} com as mensagens de validação
   */
  function salvarFontes(f) {
    const erros = validarFontes(f);
    if (erros.length) throw new Error(erros.join(' '));
    try { localStorage.setItem(FONTES_KEY, JSON.stringify(f)); } catch (e) { throw new Error('Não foi possível salvar neste navegador (modo privado?).'); }
    aplicarFontes(f);
  }

  /** Volta às planilhas do config.js. */
  function restaurarFontes() {
    try { localStorage.removeItem(FONTES_KEY); } catch (e) { /* ignora */ }
    aplicarFontes(fontes());
  }

  /** As fontes salvas diferem do padrão do config.js? */
  function fontesPersonalizadas() {
    try { return !!localStorage.getItem(FONTES_KEY); } catch (e) { return false; }
  }

  aplicarFontes(fontes());

  const MESES = ['janeiro', 'fevereiro', 'marco', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'];

  /* ------------------------------------------------------------------ */
  /* Utilidades de parsing                                               */
  /* ------------------------------------------------------------------ */

  /** Normaliza texto para comparação (sem acentos, minúsculo, espaços simples). */
  function norm(s) {
    return String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
  }

  /** Gera um id estável a partir de texto ("Ação MEJ" -> "acao-mej"). */
  function slug(s) {
    return norm(s).replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'x';
  }

  /**
   * Parser CSV (RFC 4180): aspas, vírgulas e quebras de linha dentro de campos.
   * @param {string} text
   * @returns {string[][]}
   */
  function parseCSV(text) {
    const rows = [];
    let row = [], field = '', q = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (q) {
        if (ch === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else q = false; }
        else field += ch;
      } else if (ch === '"') q = true;
      else if (ch === ',') { row.push(field); field = ''; }
      else if (ch === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
      else if (ch !== '\r') field += ch;
    }
    if (field !== '' || row.length) { row.push(field); rows.push(row); }
    return rows;
  }

  /**
   * Converte texto da planilha em número.
   * Aceita "R$ 1.234,56", "R$ (57,00)", "-R$ 3,00", "30,37%", "R$ -" (zero).
   * Erros de fórmula (#REF!, #DIV/0!, #N/A) e vazio viram null — nunca NaN.
   * @param {string} s
   * @returns {number|null}
   */
  function num(s) {
    let t = String(s ?? '').replace(/ /g, ' ').trim();
    if (!t || t.startsWith('#')) return null;
    if (/^r\$\s*-$/i.test(t)) return 0;
    if (t === '-') return null;
    const neg = /\(.*\)/.test(t) || /^-/.test(t) || /^r\$\s*-/i.test(t);
    t = t.replace(/r\$|%|\(|\)|\s|-/gi, '').replace(/\./g, '').replace(',', '.');
    if (!/^\d*\.?\d+$/.test(t)) return null;
    const v = parseFloat(t);
    return Number.isFinite(v) ? (neg ? -v : v) : null;
  }

  /** Tipo do valor pela forma como a planilha o exibe. */
  function kindOf(s) {
    const t = String(s || '');
    if (/r\$/i.test(t)) return 'money';
    if (/%\s*$/.test(t)) return 'pct';
    return 'num';
  }

  /** "15/08/2026" -> "2026-08-15" (ou null). */
  function isoDate(s) {
    const m = String(s || '').trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
    if (!m) return null;
    return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  }

  /**
   * Converte o cabeçalho de mês em "AAAA-MM" (ou null).
   * Aceita "agosto/2026" e também "Ago"/"Agosto" sem ano — nesse caso usa `year`.
   * @param {string} s
   * @param {number} [year] - ano do bloco, para cabeçalhos sem ano
   */
  function monthKey(s, year) {
    const t = norm(s);
    const m = t.match(/^([a-z]+)\/(\d{4})$/);
    if (m) {
      const i = MESES.indexOf(m[1]);
      return i < 0 ? null : `${m[2]}-${String(i + 1).padStart(2, '0')}`;
    }
    if (!year) return null;
    const i = MESES.findIndex((x) => x === t || x.slice(0, 3) === t);
    return i < 0 ? null : `${year}-${String(i + 1).padStart(2, '0')}`;
  }

  /* ------------------------------------------------------------------ */
  /* Busca                                                               */
  /* ------------------------------------------------------------------ */

  /** URL de export CSV de uma aba. O parâmetro t evita cache intermediário. */
  function csvUrl(id, gid) {
    return `https://docs.google.com/spreadsheets/d/${id}/export?format=csv&gid=${gid}&t=${Date.now()}`;
  }

  /**
   * Baixa o CSV de uma aba. Lança erro com code='denied' quando a planilha
   * não está pública (o Google responde 401/HTML de login).
   */
  async function fetchCSV(id, gid) {
    let res;
    try { res = await fetch(csvUrl(id, gid), { cache: 'no-store' }); } catch (e) {
      const err = new Error('Falha de rede ou planilha sem acesso público'); err.code = 'network'; throw err;
    }
    const text = await res.text();
    if (!res.ok || /^\s*<!doctype html/i.test(text)) {
      const err = new Error(res.status === 401 || res.status === 403 ? 'Planilha sem acesso público' : `Erro ${res.status}`);
      err.code = res.status === 401 || res.status === 403 ? 'denied' : 'http';
      throw err;
    }
    return text;
  }

  /* ------------------------------------------------------------------ */
  /* POT: [GERAL] → modelo do painel                                     */
  /* ------------------------------------------------------------------ */

  /** Localiza colunas pelo cabeçalho (tolerante a espaços/acentos e reordenação). */
  function headerIndex(header) {
    const h = header.map(norm);
    const find = (re, fallback) => { const i = h.findIndex((x) => re.test(x)); return i >= 0 ? i : fallback; };
    return {
      data: find(/^data$/, 0), desc: find(/^descricao/, 2), cat: find(/^categoria/, 3), custeio: find(/^custeio/, 4),
      centro: find(/^centro de custo/, 5), plan: find(/^valor planejado/, 6), real: find(/^valor realizado/, 7),
      revisao: find(/^revisao/, 9), coment: find(/^come?n?tarios|^cometarios/, 10), imp: find(/^importancia/, 11),
      obr: find(/^obrigatoriedade/, 12), caixa: find(/^nivel de caixa para/, 13), dir: find(/^direcionamento/, 16),
    };
  }

  /**
   * Converte as linhas da aba [GERAL] no modelo usado pelo core.js.
   *
   * Cada linha da planilha tem planejado E realizado; ela vira:
   *  - um item planejado (se Valor Planejado ≠ 0);
   *  - um lançamento realizado (se Valor Realizado ≠ 0), ligado ao item da
   *    mesma linha — ou sem item, quando não havia orçamento (gasto não orçado).
   * Os ids carregam o número da linha na planilha (R123/L123), o que permite
   * rastrear qualquer número do painel até a célula de origem.
   *
   * @param {string} geralCSV
   * @param {string|null} catsCSV
   * @returns {Object} dados no formato esperado por Fin.init
   */
  function buildPot(geralCSV, catsCSV) {
    const rows = parseCSV(geralCSV);
    const ix = headerIndex(rows[0] || []);
    const centerMap = {};
    C.centros.forEach((c) => { centerMap[norm(c.sheet)] = c; centerMap[norm(c.name)] = c; });

    const centers = C.centros.map((c, i) => ({ id: c.id, name: c.name, sheetName: c.sheet, order: i }));
    const cats = {}, items = [], transactions = [];
    let semCentro = 0, ignoradas = 0;

    for (let i = 1; i < rows.length; i++) {
      const r = rows[i];
      const date = isoDate(r[ix.data]);
      if (!date) { if (r.some((x) => x.trim())) ignoradas++; continue; }
      const planned = num(r[ix.plan]) || 0;
      const realized = num(r[ix.real]) || 0;
      if (!planned && !realized) continue;
      let ce = centerMap[norm(r[ix.centro])];
      if (!ce) { ce = { id: 'sem-centro', name: 'Sem centro', sheet: '' }; semCentro++; }
      const catName = String(r[ix.cat] || '').trim() || 'Sem categoria';
      const catId = `${ce.id}--${slug(catName)}`;
      if (!cats[catId]) cats[catId] = { id: catId, centerId: ce.id, name: catName };
      const row = i + 1; // linha real na planilha (cabeçalho = linha 1)
      const custeio = /vari/i.test(r[ix.custeio] || '') ? 'Variável' : 'Fixo';
      const desc = String(r[ix.desc] || '').trim() || '(sem descrição)';
      const note = String(r[ix.coment] || '').trim();
      let itemId = null;
      if (planned) {
        itemId = `R${row}`;
        items.push({
          id: itemId, row, month: date.slice(0, 7), date, description: desc, categoryId: catId, planned,
          realizedInRow: realized, custeio, importance: (r[ix.imp] || '').trim() || '—', obligation: (r[ix.obr] || '').trim() || '—',
          cashLevel: (r[ix.caixa] || '').trim() || '—', direction: (r[ix.dir] || '').trim(), note,
        });
      }
      if (realized) {
        transactions.push({
          id: `L${row}`, row, date, description: desc, categoryId: catId, itemId, amount: realized, type: custeio,
          status: planned ? 'Orçado' : 'Não orçado', note, source: `Planilha POT · linha ${row}`, responsible: ce.name,
        });
      }
    }
    if (semCentro) centers.push({ id: 'sem-centro', name: 'Sem centro', sheetName: '', order: 99 });

    // Catálogo oficial de categorias (para o construtor do POT)
    const catalog = [];
    if (catsCSV) {
      parseCSV(catsCSV).slice(1).forEach((r) => {
        const name = String(r[0] || '').trim();
        if (name) catalog.push({ name, custeio: /vari/i.test(r[1] || '') ? 'Variável' : 'Fixo' });
      });
    }

    const now = new Date();
    const cur = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    const months = [...new Set(items.map((i) => i.month).concat(transactions.map((t) => t.date.slice(0, 7))))].sort();
    return {
      meta: {
        company: 'Empresa JR ADM UFBA', source: 'Google Sheets', year: now.getFullYear(),
        currentQuarter: Math.ceil((now.getMonth() + 1) / 3),
        // Acumulado do ano vai até o mês corrente (meses futuros só têm planejamento)
        lastClosedMonth: months.length && months[months.length - 1] < cur ? months[months.length - 1] : cur,
        maxMonth: months[months.length - 1] || cur,
        quality: { semCentro, ignoradas, linhas: rows.length - 1 },
      },
      centers, categories: Object.values(cats), items, transactions, incomes: [], analyses: [], catalog,
    };
  }

  /* ------------------------------------------------------------------ */
  /* Indicadores: blocos abaixo de "Outros Indicadores"                  */
  /* ------------------------------------------------------------------ */

  /**
   * Interpreta os blocos de indicadores da aba Operações.
   *
   * Padrão de cada bloco na planilha:
   *   linha título  → nome do indicador + "Meta" / "Progresso"
   *   linha meses   → janeiro/AAAA … dezembro/AAAA ou Jan … Dez (+ "Total")
   *   linhas dados  → rótulo + um valor por mês (+ total, meta, progresso)
   * O parser só depende desse padrão, não de posições fixas.
   *
   * @param {string} text - CSV da aba
   * @param {string} marcador - texto a partir do qual ler ("Outros Indicadores")
   * @param {number} [anoPadrao] - ano do Painel de Bordo, para cabeçalhos "Jan", "Fev" sem ano
   * @returns {{blocks:Array, entradas:Object}} blocos e a série "Entradas totais" (usada na CMP)
   */
  function parseIndicators(text, marcador, anoPadrao) {
    const rows = parseCSV(text);
    let start = rows.findIndex((r) => r.some((c) => norm(c).includes(norm(marcador))));
    if (start < 0) start = 0;
    // Ano fictício só para detectar cabeçalhos sem ano ("Jan", "Fev"…)
    const isMonthRow = (r) => r.filter((c) => monthKey(c, 2000)).length >= 3;
    const nonEmpty = (r) => r.some((c) => c.trim());
    const blocks = [];
    const entradas = {};

    for (let i = start; i < rows.length; i++) {
      if (!isMonthRow(rows[i])) continue;
      const mrow = rows[i];
      let t = i - 1;
      while (t > start && !nonEmpty(rows[t])) t--;
      const trow = rows[t] || [];
      const months = [];
      // Cabeçalho sem ano: usa o ano escrito na linha do título (ex.: "2026") ou o ano corrente
      const yearCell = trow.map((c) => c.trim()).find((c) => /^20\d\d$/.test(c));
      const year = yearCell ? Number(yearCell) : anoPadrao || new Date().getFullYear();
      mrow.forEach((c, col) => { const k = monthKey(c, year); if (k) months.push({ col, ym: k }); });
      const firstCol = months[0].col;
      const totalCol = mrow.findIndex((c) => norm(c) === 'total');
      const metaCol = trow.findIndex((c) => norm(c) === 'meta');
      const progCol = trow.findIndex((c) => norm(c) === 'progresso');

      // Título = primeiro texto antes da coluna dos meses (ignora rótulos "1º Trimestre")
      let rawTitle = trow.slice(0, firstCol).map((c) => c.trim()).find((c) => c && !/trimestre/i.test(c)) || '';
      let note = '';
      const paren = rawTitle.match(/\(([^)]*)\)\s*$/);
      if (paren) { note = paren[1]; rawTitle = rawTitle.replace(/\s*\([^)]*\)\s*$/, ''); }

      const data = [];
      for (let j = i + 1; j < rows.length; j++) {
        const r = rows[j];
        if (isMonthRow(r) || (j + 1 < rows.length && isMonthRow(rows[j + 1]) && nonEmpty(r))) break;
        if (!nonEmpty(r)) { if (data.length && !nonEmpty(rows[j + 1] || [])) break; continue; }
        const label = r.slice(0, firstCol).map((c) => c.trim()).find((c) => c);
        if (!label || /slide do caf|informa..?es? em par/i.test(norm(label))) continue;
        const rawVals = months.map((m) => r[m.col] || '');
        const values = rawVals.map(num);
        if (values.every((v) => v === null)) continue;
        const sample = rawVals.find((v) => v.trim() && !v.trim().startsWith('#')) || '';
        const clean = (s) => { const x = String(s || '').trim(); return x && !x.startsWith('#') ? x : ''; };
        // Taxas calculadas sem "%" na célula (ex.: TCR = 60,73) são percentuais pelo nome
        let kind = kindOf(sample);
        if (kind === 'num' && /^porcentagem|^%$|taxa de conversao|rigidez operacional/.test(norm(label))) kind = 'pct';
        const rowObj = {
          label: label.replace(/\s+/g, ' '), kind, values,
          total: totalCol >= 0 ? clean(r[totalCol]) : '', meta: metaCol >= 0 ? clean(r[metaCol]) : '', progress: progCol >= 0 ? clean(r[progCol]) : '',
        };
        data.push(rowObj);
        // "R$ -" em meses futuros significa "ainda não registrado", não entrada zero
        if (/^entradas totais/.test(norm(label))) months.forEach((m, k) => { if (values[k]) entradas[m.ym] = values[k]; });
      }
      // Bloco intitulado só "%": nomeia pela razão que ele calcula (ex.: Reinvestimento em membros (% de saídas))
      if (rawTitle.length <= 2 && data.length >= 2) rawTitle = `${data[1].label} (% de ${data[0].label.toLowerCase()})`;
      // Bloco sem título na planilha: nomeia pelos próprios indicadores
      if (!rawTitle && data.length) rawTitle = data.slice(0, 3).map((d) => d.label).join(' · ');
      if (!data.length) continue;
      const ms = months.map((m) => m.ym);
      splitComposite(data).forEach((part) => {
        const title = part.title || rawTitle;
        blocks.push({ title, group: part.title ? rawTitle : '', note, months: ms, rows: part.rows });
      });
    }
    // Ids estáveis pelo título (usados na URL da visão individual); repetidos ganham sufixo
    const seen = {};
    blocks.forEach((b) => {
      const base = slug(b.title);
      seen[base] = (seen[base] || 0) + 1;
      b.id = seen[base] > 1 ? `${base}-${seen[base]}` : base;
      const withMeta = b.rows.find((r) => r.meta) || {};
      b.meta = withMeta.meta || '';
      b.progress = withMeta.progress || '';
    });
    return { blocks, entradas };
  }

  /**
   * Separa blocos que reúnem mais de um indicador calculado.
   *
   * Ex.: "Saúde Financeira" tem [Entradas, Faturamento, TCR] e
   * [Gastos Fixos, Faturamento, Rigidez Operacional]: cada taxa (linha não
   * monetária logo após valores em R$) fecha um indicador próprio, com as
   * linhas que a compõem. Blocos com uma única taxa ficam como estão.
   *
   * @param {Array} rows - linhas do bloco
   * @returns {Array<{title:string, rows:Array}>} partes (title vazio = bloco inteiro)
   */
  function splitComposite(rows) {
    const cuts = rows.map((r, i) => (i > 0 && r.kind !== 'money' && rows[i - 1].kind === 'money' ? i : -1)).filter((i) => i >= 0);
    if (cuts.length < 2) return [{ title: '', rows }];
    const parts = [];
    let from = 0;
    cuts.forEach((c) => { parts.push({ title: rows[c].label, rows: rows.slice(from, c + 1) }); from = c + 1; });
    if (from < rows.length) parts[parts.length - 1].rows.push(...rows.slice(from));
    return parts;
  }

  /**
   * Junta os indicadores de vários Painéis de Bordo (um por ano) numa série só.
   *
   * O mesmo indicador (mesmo título) em anos diferentes vira um bloco com os
   * meses de todos os anos; linhas são casadas pelo rótulo. Se dois painéis
   * tiverem o mesmo mês, vale o do painel de ano mais recente (vem depois na
   * lista, que chega ordenada por ano). A meta é a do painel mais recente.
   *
   * @param {Array<{blocks:Array, entradas:Object}>} partes - em ordem crescente de ano
   * @returns {{blocks:Array, entradas:Object}}
   */
  function mergeIndicators(partes) {
    const porTitulo = new Map();
    const entradas = {};
    partes.forEach((parte) => {
      Object.assign(entradas, parte.entradas);
      parte.blocks.forEach((b) => {
        const k = norm(b.title);
        const cur = porTitulo.get(k);
        if (!cur) { porTitulo.set(k, { ...b, rows: b.rows.map((r) => ({ ...r })) }); return; }
        const months = [...new Set([...cur.months, ...b.months])].sort();
        const valor = (blk, r, m) => { const i = blk.months.indexOf(m); return r && i >= 0 ? r.values[i] : null; };
        const labels = [...new Set([...cur.rows.map((r) => r.label), ...b.rows.map((r) => r.label)])];
        // Calcula as linhas ANTES de trocar cur.months (valor() usa os meses antigos)
        cur.rows = labels.map((lb) => {
          const velho = cur.rows.find((r) => r.label === lb);
          const novo = b.rows.find((r) => r.label === lb);
          return {
            ...(velho || novo),
            values: months.map((m) => { const v = valor(b, novo, m); return v !== null && v !== undefined ? v : valor(cur, velho, m); }),
            total: (novo || velho).total, meta: (novo && novo.meta) || (velho && velho.meta) || '', progress: (novo && novo.progress) || (velho && velho.progress) || '',
          };
        });
        cur.months = months;
        cur.meta = b.meta || cur.meta;
        cur.progress = b.progress || cur.progress;
      });
    });
    return { blocks: [...porTitulo.values()], entradas };
  }

  /* ------------------------------------------------------------------ */
  /* Cache local (última leitura boa)                                    */
  /* ------------------------------------------------------------------ */

  function readCache() {
    try { return JSON.parse(localStorage.getItem(CACHE_KEY) || 'null'); } catch (e) { return null; }
  }
  function writeCache(c) {
    try { localStorage.setItem(CACHE_KEY, JSON.stringify(c)); } catch (e) { /* cota excedida/modo privado: segue sem cache */ }
  }

  /* ------------------------------------------------------------------ */
  /* Apps Script (escrita)                                               */
  /* ------------------------------------------------------------------ */

  /** URL do Apps Script em uso (configuração local tem prioridade). */
  function scriptUrl() {
    try { return localStorage.getItem(URL_KEY) || C.appsScriptUrl || ''; } catch (e) { return C.appsScriptUrl || ''; }
  }
  function setScriptUrl(u) { try { u ? localStorage.setItem(URL_KEY, u.trim()) : localStorage.removeItem(URL_KEY); } catch (e) { /* ignora */ } }
  /** Chave de acesso (SEGURANCA: fica só no navegador de quem edita, nunca no código público). */
  function token() { try { return localStorage.getItem(TOKEN_KEY) || ''; } catch (e) { return ''; } }
  function setToken(t) { try { t ? localStorage.setItem(TOKEN_KEY, t.trim()) : localStorage.removeItem(TOKEN_KEY); } catch (e) { /* ignora */ } }
  function canWrite() { return !!(scriptUrl() && token()); }

  /**
   * Envia uma ação ao Apps Script.
   * Usa Content-Type text/plain para evitar preflight CORS (o Apps Script não responde OPTIONS).
   * @param {string} action - addItems | updateItem | deleteItem | saveAnalysis | ping
   * @param {Object} payload
   * @returns {Promise<Object>} resposta JSON ({ok:true,...})
   * @throws {Error} quando não configurado, sem rede ou recusado pelo script
   */
  async function post(action, payload = {}) {
    const url = scriptUrl();
    if (!url) throw new Error('Apps Script não configurado. Veja Configurações.');
    let res;
    try {
      res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify({ ...payload, action, token: token() }) });
    } catch (e) { throw new Error('Não foi possível falar com o Apps Script (rede ou URL incorreta).'); }
    let json;
    try { json = await res.json(); } catch (e) { throw new Error('Resposta inesperada do Apps Script. Confira se a implantação permite acesso a "Qualquer pessoa".'); }
    if (!json.ok) throw new Error(json.erro || 'O Apps Script recusou a operação.');
    return json;
  }

  /** Lê as análises da CMP salvas na planilha (via Apps Script; leitura não exige chave). */
  async function fetchAnalyses() {
    const url = scriptUrl();
    if (!url) return null;
    try {
      const res = await fetch(`${url}?action=analyses&t=${Date.now()}`);
      const j = await res.json();
      return j.ok ? j.analyses : null;
    } catch (e) { return null; }
  }

  /**
   * Lê a Biblioteca de CMPs gravada na aba [Painel - CMPs] (via Apps Script;
   * leitura pública, sem chave). É o que faz as CMPs enviadas aparecerem para
   * todas as pessoas, e não só no navegador de quem enviou.
   * @returns {Promise<Object[]|null>} null quando não há Apps Script ou ele não respondeu
   */
  async function fetchCmps() {
    const url = scriptUrl();
    if (!url) return null;
    try {
      const res = await fetch(`${url}?action=cmps&t=${Date.now()}`);
      const j = await res.json();
      return j.ok && Array.isArray(j.cmps) ? j.cmps : null;
    } catch (e) { return null; }
  }

  /**
   * Indicador com meta em % mas só em R$ na planilha (ex.: Resultado de Caixa,
   * meta 15%): acrescenta a linha percentual "Resultado (% das entradas)" =
   * Resultado ÷ Entradas totais × 100, para permitir a visão em %.
   * Meses sem entradas ficam vazios (divisão por zero não vira 0%).
   * @param {Object} b - bloco de indicador (mutado)
   */
  function derivePct(b) {
    if (!/%/.test(b.meta || '') || b.rows.some((r) => r.kind === 'pct')) return;
    const res = b.rows.find((r) => r.kind === 'money' && /^resultado/i.test(r.label));
    const base = b.rows.find((r) => r.kind === 'money' && /^entradas/i.test(r.label));
    if (!res || !base) return;
    b.rows.push({
      label: 'Resultado (% das entradas)', kind: 'pct', derived: true, total: '', meta: '', progress: '',
      values: res.values.map((v, i) => {
        const e = base.values[i];
        return v === null || !e ? null : (v / e) * 100;
      }),
    });
  }

  /* ------------------------------------------------------------------ */
  /* Carga principal                                                     */
  /* ------------------------------------------------------------------ */

  /**
   * Lê todas as fontes. Cada fonte falha de forma independente:
   * POT sem acesso → usa cache; indicadores sem acesso → página de indicadores
   * explica como compartilhar, o resto do painel segue funcionando.
   *
   * @returns {Promise<{data:Object, indicators:Object|null, status:Object}>}
   * @throws {Error} se o POT não puder ser lido e não houver cache
   */
  async function load() {
    const planilhas = C.indicadores.planilhas; // uma por ano, em ordem crescente (aplicarFontes)
    const [geral, cats, ...inds] = await Promise.allSettled([
      fetchCSV(C.pot.spreadsheetId, C.pot.gidGeral),
      C.pot.gidCategorias ? fetchCSV(C.pot.spreadsheetId, C.pot.gidCategorias) : Promise.reject(new Error('sem aba de categorias')),
      ...planilhas.map((x) => fetchCSV(x.spreadsheetId, x.gid)),
    ]);
    const cache = readCache() || {};
    // Cache de POT e categorias só vale para a mesma planilha (trocar o link não mostra dados antigos)
    const mesmaPot = cache.potId === `${C.pot.spreadsheetId}:${C.pot.gidGeral}`;
    const now = new Date().toISOString();
    const status = { loadedAt: now };

    let geralText;
    if (geral.status === 'fulfilled') { geralText = geral.value; status.pot = 'live'; }
    else if (mesmaPot && cache.geral) { geralText = cache.geral; status.pot = 'cache'; status.potError = geral.reason.message; status.cachedAt = cache.geralAt; }
    else { const e = new Error(geral.reason.message); e.code = geral.reason.code; throw e; }
    const catsText = cats.status === 'fulfilled' ? cats.value : (mesmaPot && cache.cats) || null;

    // Cada Painel de Bordo falha sozinho: os outros anos continuam aparecendo
    const indCache = cache.ind || {};
    const novoIndCache = {};
    status.indSheets = planilhas.map((x, i) => {
      const k = `${x.spreadsheetId}:${x.gid}`;
      const r = inds[i];
      if (r.status === 'fulfilled') { novoIndCache[k] = { text: r.value, at: now }; return { ano: x.ano, url: x.url, state: 'live', text: r.value }; }
      if (indCache[k]) { novoIndCache[k] = indCache[k]; return { ano: x.ano, url: x.url, state: 'cache', text: indCache[k].text, at: indCache[k].at, error: r.reason.message, code: r.reason.code }; }
      return { ano: x.ano, url: x.url, state: 'error', text: null, error: r.reason.message, code: r.reason.code };
    });
    const comDados = status.indSheets.filter((s) => s.text);
    status.ind = !comDados.length ? 'error' : status.indSheets.every((s) => s.state === 'live') ? 'live' : 'cache';
    const falha = status.indSheets.find((s) => s.state !== 'live');
    if (falha) { status.indError = `${falha.ano}: ${falha.error}`; status.indCode = falha.code; status.indCachedAt = falha.at; }

    writeCache({
      potId: `${C.pot.spreadsheetId}:${C.pot.gidGeral}`,
      geral: geralText, geralAt: status.pot === 'live' ? now : cache.geralAt,
      cats: catsText, ind: novoIndCache,
    });

    const data = buildPot(geralText, catsText);
    let indicators = null;
    if (comDados.length) {
      indicators = mergeIndicators(status.indSheets.filter((s) => s.text).map((s) => {
        const parte = parseIndicators(s.text, C.indicadores.marcador, s.ano);
        s.blocks = parte.blocks.length;
        return parte;
      }));
      // O texto bruto não precisa ficar no status (que vai para as telas)
      status.indSheets.forEach((s) => { delete s.text; });
      const hide = (C.indicadores.ocultar || []).map(norm);
      indicators.blocks = indicators.blocks.filter((b) => !hide.includes(norm(b.title)));
      indicators.blocks.forEach(derivePct);
      // Marca os blocos exibidos só pelo resultado e anexa a regra de acumulado
      // (config.indicadores.soResultado / .acumulado), casando pelo título normalizado.
      const soRes = (C.indicadores.soResultado || []).map(norm);
      const acum = Object.fromEntries(Object.entries(C.indicadores.acumulado || {}).map(([t, r]) => [norm(t), r]));
      indicators.blocks.forEach((b) => {
        b.soResultado = soRes.includes(norm(b.title));
        b.acumulado = acum[norm(b.title)] || null;
      });
      // Organiza por tema (config.grupos): define b.theme e ordena grupo → item.
      // Blocos fora das listas mantêm a ordem da planilha, no grupo "Outros".
      const grupos = C.indicadores.grupos || [];
      const rank = (b) => {
        for (let g = 0; g < grupos.length; g++) {
          const k = grupos[g].itens.map(norm).indexOf(norm(b.title));
          if (k >= 0) return [g, k, grupos[g].nome];
        }
        return [grupos.length, 0, 'Outros indicadores'];
      };
      indicators.blocks = indicators.blocks
        .map((b, i) => { const [g, k, nome] = rank(b); b.theme = nome; return { b, key: [g, k, i] }; })
        .sort((a, z) => a.key[0] - z.key[0] || a.key[1] - z.key[1] || a.key[2] - z.key[2])
        .map((x) => x.b);
      data.incomes = Object.entries(indicators.entradas).map(([month, amount]) => ({ month, amount }));
    }
    // Análises e CMPs vêm do Apps Script em paralelo (as duas são só leitura aqui)
    const [analyses, cmps] = await Promise.all([fetchAnalyses(), fetchCmps()]);
    if (analyses) data.analyses = analyses;
    status.analyses = analyses ? 'sheet' : 'local';
    data.cmps = cmps || [];
    status.cmps = cmps ? 'sheet' : 'local';
    const indLen = Object.values(novoIndCache).reduce((s, x) => s + x.text.length, 0);
    status.signature = `${C.pot.spreadsheetId}:${geralText.length}:${indLen}:${planilhas.length}:${geralText.slice(-200)}`;
    return { data, indicators, status };
  }

  window.Sheets = {
    load, post, parseCSV, num, parseIndicators, mergeIndicators, buildPot, scriptUrl, setScriptUrl, token, setToken, canWrite, norm, slug,
    fontes, salvarFontes, restaurarFontes, fontesPersonalizadas, lerLinkPlanilha, editUrl,
  };
})();
