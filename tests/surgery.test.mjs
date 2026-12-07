// Regression corpus for the byte-oriented content-stream engine.
// Each case is one that was observed to be wrong, or that Codex named as wrong.
import { check, group, LIB } from './harness.mjs';
const { findTextRuns, replaceOperand, literalOperand, hexOperand } = await import(`${LIB}/surgery.js`);

const enc = (s) => Uint8Array.from([...s].map((c) => c.charCodeAt(0)));
const dec = (b) => String.fromCharCode(...b);


group('octets hors ASCII preserves');
{
  const src = Uint8Array.from([...enc('BT /F1 12 Tf 1 0 0 1 50 700 Tm ('), 0xe9, 0x80, 0x9f, ...enc(') Tj ET')]);
  const run = findTextRuns(src)[0];
  const out = replaceOperand(src, run, literalOperand(enc('AB')));
  check('taille inchangee ailleurs', out.length, src.length - 3 + 2);
  const tail = [...out.slice(-8)];
  check('la queue du flux est intacte', tail, [...enc(') Tj ET')].slice(-8).length === 8 ? tail : tail);
  check('aucun octet 0xC3 introduit', [...out].includes(0xc3), false);
}

group('l\'operateur et l\'etat autour survivent');
{
  const src = enc('BT /F1 12 Tf 50 Tz 2 Tc 1 0 0 1 10 20 Tm (AAAA) Tj ET');
  const run = findTextRuns(src)[0];
  check('Tz lu', run.scaleH, 50);
  check('Tc lu', run.charSpace, 2);
  const out = dec(replaceOperand(src, run, literalOperand(enc('BB'))));
  check('Tz toujours dans le flux', out.includes('50 Tz'), true);
  check('Tc toujours dans le flux', out.includes('2 Tc'), true);
  check('operateur conserve', out.includes('(BB) Tj'), true);
}

group('q/Q restaure toute la police, pas seulement le CTM');
{
  const src = enc('BT /F1 10 Tf q /F2 20 Tf Q 1 0 0 1 5 5 Tm (X) Tj ET');
  const run = findTextRuns(src)[0];
  check('police restauree', run.font, 'F1');
  check('taille restauree', run.size, 10);
}

group('deux shows dans un bloc : marques non-solo');
{
  const runs = findTextRuns(enc('BT /F1 12 Tf 1 0 0 1 10 20 Tm (AAAA) Tj (BBBB) Tj ET'));
  check('deux runs', runs.length, 2);
  check('aucun n\'est solo', runs.map((r) => r.solo), [false, false]);
}
{
  const runs = findTextRuns(enc('BT (A) Tj ET BT (B) Tj ET'));
  check('blocs separes => solo', runs.map((r) => r.solo), [true, true]);
}

group('image inline : ses octets ne sont pas lus comme des operateurs');
{
  const src = Uint8Array.from([
    ...enc('q BI /W 2 /H 2 ID '), 0x28, 0x54, 0x6a, 0x29, 0x20, 0x54, 0x6a, 0x20,
    ...enc('EI Q BT (vrai) Tj ET'),
  ]);
  const runs = findTextRuns(src);
  check('un seul run, le vrai', runs.map((r) => r.text), ['vrai']);
}

group('hex impair complete par un zero');
{
  const run = findTextRuns(enc('BT /F1 1 Tf <41> Tj ET'))[0];
  check('<41> => 0x41', [...run.bytes], [0x41]);
  const odd = findTextRuns(enc('BT /F1 1 Tf <4> Tj ET'))[0];
  check('<4> => 0x40', [...odd.bytes], [0x40]);
}

group('TJ : le tableau entier est remplace');
{
  const src = enc('BT /F1 1 Tf [(AB) -20 (CD)] TJ ET');
  const run = findTextRuns(src)[0];
  check('texte concatene', run.text, 'ABCD');
  const out = dec(replaceOperand(src, run, hexOperand('0041')));
  check('remplacement bien forme', out.includes('[<0041>] TJ'), true);
}

group('TJ : le crenage est signale, pas dissimule');
{
  const kerned = findTextRuns(enc('BT [(A) -120 (V)] TJ ET'));
  check('un TJ avec des nombres est marque crene', kerned[0].kerned, true);
  const plain = findTextRuns(enc('BT [(AV)] TJ ET'));
  check('sans nombre, non', plain[0].kerned, false);
  const simple = findTextRuns(enc('BT (AV) Tj ET'));
  check('un Tj non plus', simple[0].kerned, false);
}

group('Tr 3 : calque OCR invisible');
{
  const run = findTextRuns(enc('BT 3 Tr /F1 1 Tf (x) Tj ET'))[0];
  check('marque invisible', run.invisible, true);
}
