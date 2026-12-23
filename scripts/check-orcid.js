#!/usr/bin/env node
/* Finds publications in the ORCID record that are not yet on the CV page and
   drafts them as APA-style entries; also completes "(in press)" entries whose
   Crossref record now carries year, volume and pages.
   Run by .github/workflows/publications.yml.

   Environment:
     ORCID_ID   ORCID iD to read (public API, no key needed)
     MODE       "dry" (default) only prints the proposals;
                "write" also inserts them into index.md
     OUT_DIR    where to write new-publications.json and pr-body.md (default: scripts/.out)

   Only journal articles and book chapters that carry a DOI are proposed.
   DOIs or titles listed in scripts/publications-ignore.json are skipped.
*/
const fs = require('fs');
const path = require('path');

const ORCID = process.env.ORCID_ID || '0000-0003-4131-5044';
const MODE = process.env.MODE || 'dry';
const OUT_DIR = process.env.OUT_DIR || path.join(__dirname, '.out');
const ROOT = path.resolve(__dirname, '..');
const INDEX = process.env.INDEX_MD || path.join(ROOT, 'index.md');   // INDEX_MD: alternative file, for testing
const IGNORE = path.join(__dirname, 'publications-ignore.json');
const UA = 'clintdouglas.github.io publication-check (mailto:c2.douglas@qut.edu.au)';

// ORCID work type -> which list in index.md receives the entry
const TARGETS = {
  'journal-article': { heading: '### Original research articles {#articles}', label: 'Original research articles' },
  'book-chapter': { heading: '### Book chapters {#chapters}', label: 'Book chapters' },
};

const normDoi = d => String(d || '').trim().toLowerCase().replace(/^https?:\/\/(dx\.)?doi\.org\//, '').replace(/^doi:/, '');
const normText = s => String(s || '').toLowerCase().replace(/<[^>]+>/g, '').replace(/[^a-z0-9]+/g, ' ').trim();

async function getJson(url, headers) {
  const res = await fetch(url, { headers: Object.assign({ 'User-Agent': UA, Accept: 'application/json' }, headers || {}) });
  if (!res.ok) throw new Error(url + ' -> HTTP ' + res.status);
  return res.json();
}

function initials(given) {
  if (!given) return '';
  return given.split(/[\s-]+/).filter(Boolean).map(p => p[0].toUpperCase() + '.').join(' ');
}

function apaAuthors(list) {
  const names = (list || []).map(a => {
    if (a.family) return a.family + (a.given ? ', ' + initials(a.given) : '');
    return a.name || '';
  }).filter(Boolean);
  if (names.length === 0) return '';
  if (names.length === 1) return names[0];
  if (names.length === 2) return names[0] + ' & ' + names[1];
  return names.slice(0, -1).join(', ') + ', & ' + names[names.length - 1];
}

function tidyTitle(t) {
  return String(t || '').replace(/\s+/g, ' ').replace(/<[^>]+>/g, '').trim().replace(/\.$/, '');
}

function draftEntry(cr, doi, type) {
  const year = (cr.issued && cr.issued['date-parts'] && cr.issued['date-parts'][0] && cr.issued['date-parts'][0][0]) ||
    (cr['published-online'] && cr['published-online']['date-parts'][0][0]) || 'n.d.';
  const title = tidyTitle(cr.title && cr.title[0]);
  const journal = tidyTitle(cr['container-title'] && cr['container-title'][0]);
  const pages = cr.page || cr['article-number'] || '';
  let cite = apaAuthors(cr.author) + ' (' + year + '). ' + title + '.';
  if (type === 'book-chapter') {
    const editors = apaAuthors(cr.editor);
    cite += ' In ' + (editors ? editors + ' (Eds.), ' : '') + '*' + journal + '*' + (pages ? ' (pp. ' + pages + ')' : '') + '.' + (cr.publisher ? ' ' + cr.publisher + '.' : '');
  } else {
    cite += ' *' + journal + '*';
    if (cr.volume) cite += ', *' + cr.volume + '*' + (cr.issue ? '(' + cr.issue + ')' : '');
    if (pages) cite += ', ' + pages.replace(/-/g, '–');
    cite += '.';
  }
  cite += ' <https://doi.org/' + doi + '>';
  return { cite, year, title, journal };
}

async function main() {
  const md = fs.readFileSync(INDEX, 'utf8');
  const pageDois = new Set([...md.matchAll(/doi\.org\/(10\.[^>\s)]+)/g)].map(m => normDoi(m[1])));
  const pageText = normText(md);
  let ignore = { dois: [], titles: [] };
  try { ignore = JSON.parse(fs.readFileSync(IGNORE, 'utf8')); } catch (e) { /* optional */ }
  const ignoreDois = new Set((ignore.dois || []).map(normDoi));
  const ignoreTitles = (ignore.titles || []).map(normText);

  const data = await getJson('https://pub.orcid.org/v3.0/' + ORCID + '/works');
  // A work can be reported by several sources (QUT PURE, Crossref, ...); look at all of them.
  const PREPRINT_TYPES = ['preprint', 'conference-abstract', 'conference-poster', 'conference-presentation', 'data-set', 'other'];
  const works = (data.group || []).map(g => {
    const summaries = g['work-summary'] || [];
    const s = summaries[0];
    const types = summaries.map(x => x.type);
    let doi = null;
    for (const x of summaries) {
      const ids = (x['external-ids'] && x['external-ids']['external-id']) || [];
      const d = ids.find(i => i['external-id-type'] === 'doi');
      if (d) { doi = normDoi(d['external-id-value']); break; }
    }
    return {
      title: s.title && s.title.title && s.title.title.value,
      year: s['publication-date'] && s['publication-date'].year && s['publication-date'].year.value,
      type: types.find(t => TARGETS[t]) || s.type,
      preprint: types.some(t => PREPRINT_TYPES.includes(t)) || /^10\.1101\//.test(doi || ''),   // medRxiv/bioRxiv
      doi,
      putCode: s['put-code'],
    };
  });

  const candidates = works.filter(w => TARGETS[w.type] && !w.preprint && w.doi && !pageDois.has(w.doi) && !ignoreDois.has(w.doi))
    .filter(w => {
      const t = normText(w.title);
      if (t.length > 25 && pageText.includes(t.slice(0, 60))) return false;      // same paper, different/missing DOI on the page
      return !ignoreTitles.some(x => x && t.startsWith(x.slice(0, 60)));
    });

  console.log('ORCID works: ' + works.length + '; on page: ' + pageDois.size + ' DOIs; new candidates: ' + candidates.length);

  const proposals = [];
  for (const w of candidates) {
    try {
      const cr = (await getJson('https://api.crossref.org/works/' + encodeURIComponent(w.doi))).message;
      if (!['journal-article', 'book-chapter', 'book-section'].includes(cr.type)) {   // e.g. posted-content = preprint
        console.log(' - skipped ' + w.doi + ' (Crossref type ' + cr.type + ')');
        continue;
      }
      const d = draftEntry(cr, w.doi, w.type);
      proposals.push({ doi: w.doi, type: w.type, list: TARGETS[w.type].label, year: d.year, title: d.title, journal: d.journal, cite: d.cite, orcid: 'https://orcid.org/' + ORCID + '/work/' + w.putCode });
    } catch (e) {
      proposals.push({ doi: w.doi, type: w.type, list: TARGETS[w.type].label, year: w.year, title: w.title, cite: null, error: e.message, orcid: 'https://orcid.org/' + ORCID + '/work/' + w.putCode });
    }
  }
  proposals.sort((a, b) => String(b.year).localeCompare(String(a.year)));

  // ---- "(in press)" entries already on the page: once Crossref has year + volume + pages, propose the completed reference ----
  const updates = [];
  for (const line of md.split('\n')) {
    if (!/\(in press\)/i.test(line)) continue;
    const m = line.match(/doi\.org\/(10\.[^>\s)\]]+)/);
    if (!m) continue;
    const doi = normDoi(m[1]);
    if (ignoreDois.has(doi)) continue;
    let cr;
    try { cr = (await getJson('https://api.crossref.org/works/' + encodeURIComponent(doi))).message; } catch (e) { continue; }   // 404 = DOI not live yet
    const neu = completeInPress(line, cr, doi);
    if (neu && neu !== line) updates.push({ doi, old: line, neu, title: tidyTitle(cr.title && cr.title[0]) });
  }
  console.log('in-press entries now published: ' + updates.length);

  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(path.join(OUT_DIR, 'new-publications.json'), JSON.stringify({ proposals, updates }, null, 2) + '\n');

  const body = [];
  if (proposals.length) {
    body.push('ORCID lists ' + proposals.length + ' publication' + (proposals.length === 1 ? '' : 's') + ' with a DOI that ' + (proposals.length === 1 ? 'is' : 'are') + ' not on the CV page yet. Each has been drafted from its Crossref record and inserted at the top of the matching list in `index.md`.');
    body.push('');
    body.push('Before merging, for each new entry:');
    body.push('- [ ] check author order, initials and the title against the published paper');
    body.push('- [ ] move it to another list (or delete it) if it is not an original research article / book chapter');
    body.push('');
    for (const p of proposals) {
      body.push('### ' + (p.title || p.doi));
      body.push('- List: **' + p.list + '**  ·  DOI: https://doi.org/' + p.doi + '  ·  [ORCID record](' + p.orcid + ')');
      body.push(p.cite ? '- Drafted entry: `' + p.cite + '`' : '- Could not fetch the Crossref record (' + p.error + '); add it by hand.');
      body.push('');
    }
  }
  if (updates.length) {
    body.push('## Now published (listed as "in press")');
    body.push('');
    body.push('Crossref now has the year, volume and pages for ' + (updates.length === 1 ? 'this entry' : 'these entries') + '; the reference has been completed in place. Check the details against the journal before merging.');
    body.push('');
    for (const u of updates) {
      body.push('### ' + (u.title || u.doi));
      body.push('- Was: `' + u.old.replace(/^\d+\.\s*/, '') + '`');
      body.push('- Now: `' + u.neu.replace(/^\d+\.\s*/, '') + '`');
      body.push('');
    }
  }
  body.push('Not wanted? Add the DOI to `scripts/publications-ignore.json` and close this pull request; it will not be proposed again.');
  fs.writeFileSync(path.join(OUT_DIR, 'pr-body.md'), body.join('\n') + '\n');

  let inserted = 0;
  if (MODE === 'write' && (proposals.some(p => p.cite) || updates.length)) {
    let out = md;
    for (const u of updates) {
      if (out.includes(u.old)) { out = out.replace(u.old, u.neu); inserted++; }
    }
    for (const p of proposals.filter(x => x.cite).reverse()) {
      const heading = TARGETS[p.type].heading;
      const at = out.indexOf(heading);
      if (at === -1) { console.warn('heading not found for ' + p.doi + ': ' + heading); continue; }
      const listStart = out.indexOf('\n1. ', at);
      if (listStart === -1) { console.warn('list not found after ' + heading); continue; }
      out = out.slice(0, listStart + 1) + '1. ' + p.cite + '\n' + out.slice(listStart + 1);
      inserted++;
    }
    if (out !== md) fs.writeFileSync(INDEX, out);
  }

  proposals.forEach(p => console.log(' - [' + p.list + '] ' + (p.cite || p.title + ' (' + p.error + ')')));
  updates.forEach(u => console.log(' - [now published] ' + u.neu.replace(/^\d+\.\s*/, '')));
  const count = proposals.length + updates.length;
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, 'count=' + count + '\ninserted=' + inserted + '\n');
}

/* Rewrite one "(in press)" reference line with the final details from its Crossref record.
   Keeps the author/title part as written; rebuilds "*Journal*, *vol*(issue), pages. <doi>".
   Returns null when the record is not final yet (no year, volume or pages). */
function completeInPress(line, cr, doi) {
  const year = cr.issued && cr.issued['date-parts'] && cr.issued['date-parts'][0] && cr.issued['date-parts'][0][0];
  const vol = cr.volume;
  let pages = cr.page || cr['article-number'] || '';
  if (/^[a-z]+\.\d+$/i.test(String(pages))) pages = '';   // publisher placeholder such as Wiley's "jan.70853" (real e-locators are numeric or e-prefixed)
  if (!year || !vol || !pages) return null;
  const linkAt = Math.max(line.lastIndexOf(' <http'), line.lastIndexOf(' [http'));
  if (linkAt === -1) return null;
  const head = line.slice(0, linkAt);
  const re = /\*([^*]*[A-Za-z][^*]*)\*/g;                 // the journal is the last italic span with letters before the link
  let m, journal = null;
  while ((m = re.exec(head))) journal = m;
  if (!journal) return null;
  const before = head.slice(0, journal.index).replace(/\(in press\)/i, '(' + year + ')');
  return before + '*' + journal[1] + '*, *' + vol + '*' + (cr.issue ? '(' + cr.issue + ')' : '') + ', ' + String(pages).replace(/-/g, '–') + '. <https://doi.org/' + doi + '>';
}

module.exports = { completeInPress };
if (require.main === module) main().catch(e => { console.error('check-orcid: ' + e.message); process.exit(1); });
