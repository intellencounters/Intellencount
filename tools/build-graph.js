#!/usr/bin/env node
/*
 * Builds data/graph.json for the constellation page from the real books.
 *
 *   node tools/build-graph.js
 *
 * Nodes: one per book, one per chapter, one per cross-cutting theme.
 * Links: book -> its chapters (structural), theme -> the books it runs through
 *        (thematic). The theme links are the interesting ones: they are what
 *        make the ten disciplines one connected body of thought.
 *
 * Theme membership is editorial, not computed — each mapping below is a claim
 * that the theme is genuinely developed in that book, not merely mentioned.
 */
'use strict';
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');
const BOOKS = path.join(ROOT, 'books');
const OUT = path.join(ROOT, 'data', 'graph.json');

/* Distinct hue per book, ordered to avoid adjacent collisions. */
const COLORS = {
  philosophy:   '#c9a227',
  psychology:   '#e0674f',
  sociology:    '#4f9ee0',
  anthropology: '#57b894',
  economics:    '#b0703c',
  politics:     '#8d7ae0',
  history:      '#c1596f',
  ai:           '#3fb6c4',
  cognition:    '#7fb03f',
  spirituality: '#b866b0'
};

const SHORT = {
  philosophy: 'Philosophy',
  psychology: 'Psychology',
  sociology: 'Sociology',
  anthropology: 'Anthropology',
  economics: 'Economics',
  politics: 'Politics & Law',
  history: 'History',
  ai: 'AI & Machine Learning',
  cognition: 'Cognitive Science',
  spirituality: 'Wisdom Traditions'
};

const THEMES = [
  { id: 'identity',   label: 'Identity & the Self',    books: ['psychology', 'sociology', 'anthropology', 'spirituality', 'philosophy'] },
  { id: 'power',      label: 'Power & Authority',      books: ['politics', 'sociology', 'history', 'economics'] },
  { id: 'evidence',   label: 'Evidence & Uncertainty', books: ['philosophy', 'cognition', 'ai', 'history'] },
  { id: 'culture',    label: 'Culture & Difference',   books: ['anthropology', 'sociology', 'history', 'spirituality'] },
  { id: 'work',       label: 'Work & Dignity',         books: ['sociology', 'economics', 'ai', 'politics'] },
  { id: 'family',     label: 'Family & Expectation',   books: ['sociology', 'psychology', 'philosophy', 'spirituality'] },
  { id: 'money',      label: 'Money & Scarcity',       books: ['economics', 'psychology', 'politics', 'sociology'] },
  { id: 'learning',   label: 'Learning & Memory',      books: ['cognition', 'ai', 'history', 'philosophy'] },
  { id: 'meaning',    label: 'Meaning & Mortality',    books: ['spirituality', 'philosophy', 'psychology'] },
  { id: 'machines',   label: 'Machines & Automation',  books: ['ai', 'economics', 'cognition', 'politics'] },
  { id: 'migration',  label: 'Migration & Belonging',  books: ['sociology', 'anthropology', 'history', 'economics', 'politics'] },
  { id: 'language',   label: 'Language & Meaning',     books: ['anthropology', 'cognition', 'politics', 'ai'] },
  { id: 'justice',    label: 'Ethics & Justice',       books: ['philosophy', 'politics', 'spirituality', 'ai'] },
  { id: 'time',       label: 'Time & Change',          books: ['history', 'sociology', 'cognition', 'economics'] }
];

function read(p) { return fs.readFileSync(p, 'utf8'); }

function main() {
  const index = JSON.parse(read(path.join(BOOKS, 'index.json'))).books;
  const nodes = [];
  const links = [];

  index.forEach((id, i) => {
    const b = JSON.parse(read(path.join(BOOKS, id, 'book.json')));
    const color = COLORS[id] || '#8899aa';

    nodes.push({
      id: 'book:' + id,
      type: 'book',
      label: SHORT[id] || b.title,
      title: b.title,
      subject: b.subject || '',
      description: b.description || '',
      color: color,
      href: '#/book/' + id,
      order: i + 1,
      chapters: b.chapters.length
    });

    b.chapters.forEach((ch, ci) => {
      const cid = 'ch:' + id + ':' + ch.id;
      nodes.push({
        id: cid,
        type: 'chapter',
        label: ch.title.replace(/^\d+\.\s*/, ''),
        title: ch.title,
        book: SHORT[id] || b.title,
        color: color,
        href: '#/book/' + id + '/' + ch.id,
        order: ci + 1
      });
      links.push({ source: 'book:' + id, target: cid, kind: 'contains' });
    });
  });

  const known = new Set(index);
  THEMES.forEach(t => {
    t.books.forEach(b => {
      if (!known.has(b)) throw new Error('theme "' + t.id + '" references unknown book "' + b + '"');
    });
    nodes.push({
      id: 'theme:' + t.id,
      type: 'theme',
      label: t.label,
      title: t.label,
      color: '#d8d2c4',
      books: t.books.map(b => SHORT[b] || b),
      hrefs: t.books.map(b => ({ label: SHORT[b] || b, href: '#/book/' + b }))
    });
    t.books.forEach(b => {
      links.push({ source: 'theme:' + t.id, target: 'book:' + b, kind: 'runs-through' });
    });
  });

  const out = {
    generated: 'run tools/build-graph.js to regenerate',
    counts: {
      books: nodes.filter(n => n.type === 'book').length,
      chapters: nodes.filter(n => n.type === 'chapter').length,
      themes: nodes.filter(n => n.type === 'theme').length,
      links: links.length
    },
    nodes: nodes,
    links: links
  };

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2) + '\n');
  console.log('wrote data/graph.json —',
    out.counts.books, 'books,',
    out.counts.chapters, 'chapters,',
    out.counts.themes, 'themes,',
    out.counts.links, 'links');
}

main();
